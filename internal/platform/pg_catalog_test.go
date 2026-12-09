package platform

import (
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"

	"steward/internal/auth"
	"steward/internal/objects"
	"steward/internal/postgres"
)

// The administrator DSN is used only to create and drop this test's random database.
func TestPostgresCatalogMigrationAndRestart(t *testing.T) {
	source := os.Getenv("STEWARD_TEST_DATABASE_URL")
	if source == "" {
		t.Skip("set STEWARD_TEST_DATABASE_URL to run with PostgreSQL")
	}
	adminDB, err := sql.Open("pgx", source)
	if err != nil {
		t.Fatal(err)
	}
	defer adminDB.Close()
	databaseName := "steward_test_" + newID()
	ident := pgx.Identifier{databaseName}.Sanitize()
	if _, err := adminDB.Exec("CREATE DATABASE " + ident); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := adminDB.Exec("DROP DATABASE " + ident); err != nil {
			t.Error(err)
		}
	}()
	conf, err := pgx.ParseConfig(source)
	if err != nil {
		t.Fatal(err)
	}
	conf.Database = databaseName
	dsn := stdlib.RegisterConnConfig(conf)
	defer stdlib.UnregisterConnConfig(dsn)
	open := func() *postgres.Store {
		t.Helper()
		db, err := postgres.Open(context.Background(), dsn)
		if err != nil {
			t.Fatal(err)
		}
		return db
	}
	data := t.TempDir()
	legacy, err := auth.Open(data, false)
	if err != nil {
		t.Fatal(err)
	}
	enrollment, err := legacy.Bootstrap("测试", "tester@example.test", "A!9b"+strings.Repeat("z", 28), "")
	if err != nil {
		t.Fatal(err)
	}
	uid := enrollment.User.ID
	st := emptyState()
	st.Groups["g"] = Group{ID: "g", Name: "测试组", MemberIDs: []string{uid}}
	st.Buckets["b"] = Bucket{ID: "b", Name: "test-bucket", Grants: map[string]string{uid: "write"}, GroupGrants: map[string]string{"g": "read"}, Mode: "remote"}
	st.Keys["k"] = Key{ID: "k", OwnerID: uid, keyDraft: keyDraft{BucketID: "b", Protocol: "s3", Mode: "read"}}
	st.S3Secrets["k"] = "example-s3-test"
	yesterday := time.Now().In(reportingZone).AddDate(0, 0, -1)
	st.Files["b"] = map[string]File{"a.txt": {Path: "a.txt", Size: 123, ETag: "etag1", DiscoveredAt: yesterday}}
	st.Events = append(st.Events, Event{ID: "event1", Action: "legacy", KeyID: "k", At: time.Now()})
	st.Notifications.Host = "example.test"
	st.SMTPPassword = "example-smtp-test"
	st.AlertState["b"] = "sent"
	writeLegacy := func() {
		t.Helper()
		raw, err := json.Marshal(st)
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(filepath.Join(data, "catalog.json"), raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	db := open()
	defer func() {
		if db != nil {
			db.Close()
		}
	}()
	if extra, err := postgres.Open(context.Background(), dsn); err == nil {
		extra.Close()
		t.Fatal("concurrent active store")
	}
	st.Buckets["b"].Grants["missing-account"] = "read"
	writeLegacy()
	if err = ImportPostgres(db, data); err == nil {
		t.Fatal("expected foreign-key rejection")
	}
	users, err := auth.OpenPostgres(db, false)
	if err != nil || len(users.Users()) != 0 {
		t.Fatal("failed migration did not roll back")
	}
	delete(st.Buckets["b"].Grants, "missing-account")
	writeLegacy()
	if err = ImportPostgres(db, data); err != nil {
		t.Fatal(err)
	}
	if err = ImportPostgres(db, data); err == nil {
		t.Fatal("accepted re-import into nonempty DB")
	}
	// Verify the imported ledger, then simulate an existing PostgreSQL catalog
	// from before daily tracking was introduced.
	if err = db.Tx(func(tx *sql.Tx) error {
		var count, size int
		if err := tx.QueryRow("SELECT added_count,added_bytes FROM steward.bucket_daily_usage WHERE bucket_id=$1 AND day=$2", "b", yesterday.Format(time.DateOnly)).Scan(&count, &size); err != nil {
			return err
		}
		if count != 1 || size != 123 {
			t.Errorf("incorrect imported history: count=%d bytes=%d", count, size)
		}
		_, err := tx.Exec("DELETE FROM steward.bucket_daily_usage")
		return err
	}); err != nil {
		t.Fatal(err)
	}
	blobs, err := objects.New(filepath.Join(data, "objects"))
	if err != nil {
		t.Fatal(err)
	}
	defer blobs.Close()
	users, err = auth.OpenPostgres(db, false)
	if err != nil {
		t.Fatal(err)
	}
	if u, ok := users.User(uid); !ok || u.Email != enrollment.User.Email {
		t.Fatal("missing migrated account")
	}
	server, err := OpenPostgres(db, data, users, blobs, 1024)
	if err != nil {
		t.Fatal(err)
	}
	if got := server.state; got.Groups["g"].MemberIDs[0] != uid || got.Buckets["b"].GroupGrants["g"] != "read" || got.Files["b"]["a.txt"].Size != 123 || got.S3Secrets["k"] != st.S3Secrets["k"] || got.SMTPPassword != st.SMTPPassword || got.AlertState["b"] != "sent" {
		t.Fatal("catalog did not round trip")
	}
	next, err := server.draft()
	if err != nil {
		t.Fatal(err)
	}
	delete(next.Files["b"], "a.txt")
	next.S3Secrets["k"] = "rotated"
	next.Events = append(next.Events, Event{ID: "event2", At: time.Now(), Action: "rotation", Kind: "review", Review: &Review{BucketID: "b", File: File{Path: "review.txt", Inspection: "blocked"}}})
	if err = server.save(next); err != nil {
		t.Fatal(err)
	}
	if err = server.recordLocked(Event{ID: "event3", At: time.Now(), Action: "audit"}); err != nil {
		t.Fatal(err)
	}
	db.Close()
	db = nil
	db = open()
	users, err = auth.OpenPostgres(db, false)
	if err != nil {
		t.Fatal(err)
	}
	reloaded, err := OpenPostgres(db, data, users, blobs, 1024)
	if err != nil {
		t.Fatal(err)
	}
	got := reloaded.state
	if row := got.DailyUsage["b"][yesterday.Format(time.DateOnly)]; row != (DailyUsage{AddedCount: 1, AddedBytes: 123, NetBytes: 123}) {
		t.Fatalf("lost the migrated discovery day after removal and restart: %+v", row)
	}
	if row := usageTrend(got, "b", 1, time.Now())[0]; row.Count != 0 || row.Bytes != 0 || row.NetBytes != -123 || row.TotalBytes != 0 {
		t.Fatalf("incorrect daily balance after removal and restart: %+v", row)
	}
	if len(got.Events) != 3 || got.Events[1].Review == nil || got.Events[1].Review.File.Path != "review.txt" || got.Events[1].Kind != "review" || len(got.Files["b"]) != 0 || got.S3Secrets["k"] != "rotated" {
		t.Fatal("restart lost incremental catalog changes")
	}
	if _, err = OpenPostgres(db, t.TempDir(), users, blobs, 1024); err == nil {
		t.Fatal("accepted unrelated disk directory")
	}
}
