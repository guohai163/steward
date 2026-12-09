package platform

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"time"

	"steward/internal/auth"
	"steward/internal/objects"
	"steward/internal/postgres"
)

// A document stores one typed entity per row. Parent identifiers, account
// membership, bucket grants, object paths and audit events have relational keys.
type documentSet struct {
	load func(*sql.Tx) error
	sync func(*sql.Tx) error
}

func documents[T any](table string, previous, current map[string]T) documentSet {
	table = "steward." + table // table names are constants from catalogTables
	return documentSet{
		load: func(tx *sql.Tx) error {
			return eachRow(tx, "SELECT id,data FROM "+table, func(rows *sql.Rows) error {
				var id string
				var raw []byte
				if err := rows.Scan(&id, &raw); err != nil {
					return err
				}
				var item T
				if err := json.Unmarshal(raw, &item); err != nil {
					return err
				}
				current[id] = item
				return nil
			})
		},
		sync: func(tx *sql.Tx) error {
			for id, value := range current {
				if old, ok := previous[id]; ok && reflect.DeepEqual(old, value) {
					continue
				}
				raw, err := json.Marshal(value)
				if err != nil {
					return err
				}
				if _, err = tx.Exec("INSERT INTO "+table+" (id,data) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET data=excluded.data", id, raw); err != nil {
					return err
				}
			}
			for id := range previous {
				if _, ok := current[id]; !ok {
					if _, err := tx.Exec("DELETE FROM "+table+" WHERE id=$1", id); err != nil {
						return err
					}
				}
			}
			return nil
		},
	}
}
func pgBuckets(src map[string]Bucket) map[string]Bucket {
	out := maps.Clone(src)
	for id, b := range out {
		b.Grants = nil
		b.GroupGrants = nil
		out[id] = b
	}
	return out
}
func pgGroups(src map[string]Group) map[string]Group {
	out := maps.Clone(src)
	for id, g := range out {
		g.MemberIDs = nil
		out[id] = g
	}
	return out
}
func catalogTables(old, st *State) []documentSet {
	return []documentSet{
		documents("buckets", old.Buckets, st.Buckets), documents("groups", old.Groups, st.Groups),
		documents("header_rules", old.Rules, st.Rules), documents("models", old.Models, st.Models),
		documents("prompts", old.Prompts, st.Prompts), documents("access_keys", old.Keys, st.Keys),
		documents("key_hashes", old.SecretHashes, st.SecretHashes), documents("s3_secrets", old.S3Secrets, st.S3Secrets),
		documents("model_credentials", old.ModelSecrets, st.ModelSecrets), documents("alert_state", old.AlertState, st.AlertState),
	}
}
func eachRow(tx *sql.Tx, query string, fn func(*sql.Rows) error) error {
	rows, err := tx.Query(query)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := fn(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}

func appendEvent(tx *sql.Tx, ev Event) error {
	var review []byte
	if ev.Review != nil {
		raw, err := json.Marshal(ev.Review)
		if err != nil {
			return err
		}
		review = raw
	}
	_, err := tx.Exec("INSERT INTO steward.audit_events (id,at,actor,action,target,result,detail,ip,key_id,kind,review) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", ev.ID, ev.At, ev.Actor, ev.Action, ev.Target, ev.Result, ev.Detail, ev.IP, ev.KeyID, ev.Kind, review)
	return err
}

func saveCatalog(tx *sql.Tx, old, st *State) error {
	if old == nil {
		old = &State{}
	}
	oldDocs, nextDocs := *old, *st
	oldDocs.Buckets, nextDocs.Buckets = pgBuckets(old.Buckets), pgBuckets(st.Buckets)
	oldDocs.Groups, nextDocs.Groups = pgGroups(old.Groups), pgGroups(st.Groups)
	for _, table := range catalogTables(&oldDocs, &nextDocs) {
		if err := table.sync(tx); err != nil {
			return err
		}
	}
	for id, b := range st.Buckets {
		if err := syncGrants(tx, "account_grants", "account_id", id, old.Buckets[id].Grants, b.Grants); err != nil {
			return err
		}
		if err := syncGrants(tx, "group_grants", "group_id", id, old.Buckets[id].GroupGrants, b.GroupGrants); err != nil {
			return err
		}
	}
	for id, g := range st.Groups {
		if slices.Equal(g.MemberIDs, old.Groups[id].MemberIDs) {
			continue
		}
		if _, err := tx.Exec("DELETE FROM steward.group_members WHERE group_id=$1", id); err != nil {
			return err
		}
		for _, member := range g.MemberIDs {
			if _, err := tx.Exec("INSERT INTO steward.group_members (group_id,account_id) VALUES ($1,$2)", id, member); err != nil {
				return err
			}
		}
	}
	for id, files := range st.Files {
		for path, f := range files {
			if before, ok := old.Files[id][path]; ok && before == f {
				continue
			}
			raw, err := json.Marshal(f)
			if err != nil {
				return err
			}
			if _, err = tx.Exec("INSERT INTO steward.files(bucket_id,path,data) VALUES($1,$2,$3) ON CONFLICT(bucket_id,path) DO UPDATE SET data=excluded.data", id, path, raw); err != nil {
				return err
			}
		}
	}
	for id, files := range old.Files {
		for path := range files {
			if _, ok := st.Files[id][path]; !ok {
				if _, err := tx.Exec("DELETE FROM steward.files WHERE bucket_id=$1 AND path=$2", id, path); err != nil {
					return err
				}
			}
		}
	}
	for id, rows := range st.DailyUsage {
		for day, r := range rows {
			if prev, ok := old.DailyUsage[id][day]; ok && prev == r {
				continue
			}
			if _, err := tx.Exec("INSERT INTO steward.bucket_daily_usage(bucket_id,day,added_count,added_bytes,net_bytes) VALUES($1,$2,$3,$4,$5) ON CONFLICT(bucket_id,day) DO UPDATE SET added_count=excluded.added_count,added_bytes=excluded.added_bytes,net_bytes=excluded.net_bytes", id, day, r.AddedCount, r.AddedBytes, r.NetBytes); err != nil {
				return err
			}
		}
	}
	if len(st.Events) < len(old.Events) {
		return errors.New("cannot truncate audit history")
	}
	for _, ev := range st.Events[len(old.Events):] {
		if err := appendEvent(tx, ev); err != nil {
			return err
		}
	}
	if st.Notifications != old.Notifications || st.SMTPPassword != old.SMTPPassword {
		raw, err := json.Marshal(pgSettings{st.Notifications, st.SMTPPassword})
		if err != nil {
			return err
		}
		_, err = tx.Exec("INSERT INTO steward.settings(id,data) VALUES('notifications',$1) ON CONFLICT(id) DO UPDATE SET data=excluded.data", raw)
		return err
	}
	return nil
}

type pgSettings struct {
	Notifications NotificationSettings
	SMTPPassword  string
}

func syncGrants(tx *sql.Tx, table, column, id string, old, grants map[string]string) error {
	if maps.Equal(old, grants) {
		return nil
	}
	if _, err := tx.Exec("DELETE FROM steward."+table+" WHERE bucket_id=$1", id); err != nil {
		return err
	}
	for subject, mode := range grants {
		if _, err := tx.Exec("INSERT INTO steward."+table+" (bucket_id,"+column+",mode) VALUES ($1,$2,$3)", id, subject, mode); err != nil {
			return err
		}
	}
	return nil
}

func readPGCatalog(tx *sql.Tx) (*State, error) {
	st := emptyState()
	clear(st.Rules)
	clear(st.Prompts)
	for _, t := range catalogTables(&State{}, st) {
		if err := t.load(tx); err != nil {
			return nil, err
		}
	}
	for id, b := range st.Buckets {
		b.Grants = map[string]string{}
		b.GroupGrants = map[string]string{}
		st.Buckets[id] = b
		st.Files[id] = map[string]File{}
	}
	for _, accountGrant := range []bool{true, false} {
		query := "SELECT bucket_id,account_id,mode FROM steward.account_grants"
		if !accountGrant {
			query = "SELECT bucket_id,group_id,mode FROM steward.group_grants"
		}
		if err := eachRow(tx, query, func(rows *sql.Rows) error {
			var bucket, subject, mode string
			if err := rows.Scan(&bucket, &subject, &mode); err != nil {
				return err
			}
			if accountGrant {
				st.Buckets[bucket].Grants[subject] = mode
			} else {
				st.Buckets[bucket].GroupGrants[subject] = mode
			}
			return nil
		}); err != nil {
			return nil, err
		}
	}
	if err := eachRow(tx, "SELECT group_id,account_id FROM steward.group_members ORDER BY account_id", func(rows *sql.Rows) error {
		var id, uid string
		if err := rows.Scan(&id, &uid); err != nil {
			return err
		}
		g := st.Groups[id]
		g.MemberIDs = append(g.MemberIDs, uid)
		st.Groups[id] = g
		return nil
	}); err != nil {
		return nil, err
	}
	if err := eachRow(tx, "SELECT bucket_id,path,data FROM steward.files", func(rows *sql.Rows) error {
		var bucket, path string
		var raw []byte
		if err := rows.Scan(&bucket, &path, &raw); err != nil {
			return err
		}
		var f File
		if err := json.Unmarshal(raw, &f); err != nil {
			return err
		}
		st.Files[bucket][path] = f
		return nil
	}); err != nil {
		return nil, err
	}
	if err := eachRow(tx, "SELECT bucket_id,to_char(day,'YYYY-MM-DD'),added_count,added_bytes,net_bytes FROM steward.bucket_daily_usage", func(rows *sql.Rows) error {
		var id, day string
		var r DailyUsage
		if err := rows.Scan(&id, &day, &r.AddedCount, &r.AddedBytes, &r.NetBytes); err != nil {
			return err
		}
		if st.DailyUsage == nil {
			st.DailyUsage = usageHistory{}
		}
		if st.DailyUsage[id] == nil {
			st.DailyUsage[id] = map[string]DailyUsage{}
		}
		st.DailyUsage[id][day] = r
		return nil
	}); err != nil {
		return nil, err
	}
	if err := eachRow(tx, "SELECT id,at,actor,action,target,result,detail,ip,key_id,kind,review FROM steward.audit_events ORDER BY seq", func(rows *sql.Rows) error {
		var ev Event
		var review []byte
		if err := rows.Scan(&ev.ID, &ev.At, &ev.Actor, &ev.Action, &ev.Target, &ev.Result, &ev.Detail, &ev.IP, &ev.KeyID, &ev.Kind, &review); err != nil {
			return err
		}
		if len(review) > 0 {
			if err := json.Unmarshal(review, &ev.Review); err != nil {
				return err
			}
		}
		st.Events = append(st.Events, ev)
		return nil
	}); err != nil {
		return nil, err
	}
	var raw []byte
	err := tx.QueryRow("SELECT data FROM steward.settings WHERE id='notifications'").Scan(&raw)
	if err == nil {
		var settings pgSettings
		if err = json.Unmarshal(raw, &settings); err != nil {
			return nil, err
		}
		st.Notifications, st.SMTPPassword = settings.Notifications, settings.SMTPPassword
	} else if err != sql.ErrNoRows {
		return nil, err
	}
	st.initFeatures()
	return st, nil
}

// Disk identity also travels with backups of the local content store.
func diskID(dataDir string) (string, error) {
	path := filepath.Join(dataDir, ".catalog-id")
	raw, err := os.ReadFile(path)
	if err == nil {
		id := strings.TrimSpace(string(raw))
		if len(id) != 32 {
			return "", errors.New("invalid data directory identity")
		}
		return id, nil
	}
	if !os.IsNotExist(err) {
		return "", err
	}
	id := newID()
	err = os.WriteFile(path, []byte(id+"\n"), 0600)
	return id, err
}

func OpenPostgres(db *postgres.Store, dataDir string, users *auth.Store, blobs *objects.Store, maxUpload int64) (*Server, error) {
	s, err := newServer(dataDir, users, blobs, maxUpload)
	if err != nil {
		return nil, err
	}
	id, err := diskID(dataDir)
	if err != nil {
		return nil, err
	}
	s.pg = db
	err = db.Tx(func(tx *sql.Tx) error {
		var stored string
		err := tx.QueryRow("SELECT data_id FROM steward.catalog WHERE singleton").Scan(&stored)
		if err == sql.ErrNoRows {
			if _, err := os.Stat(s.catalogPath); err == nil {
				return errors.New("发现旧目录，请先使用 migrate 迁移到空数据库")
			}
			pending, err := blobs.HasPendingPublications()
			if err != nil {
				return err
			}
			if pending {
				return errors.New("pending objects require original catalog")
			}
			s.state = emptyState()
			if _, err := tx.Exec("INSERT INTO steward.catalog VALUES (true,1,$1)", id); err != nil {
				return err
			}
			return saveCatalog(tx, nil, s.state)
		}
		if err != nil {
			return err
		}
		if stored != id {
			return errors.New("数据目录与数据库不配对，请使用同一备份中的数据目录")
		}
		s.state, err = readPGCatalog(tx)
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.finishOpen()
}

// ImportPostgres copies both account and catalog records inside one transaction.
// Legacy files remain available for rollback. A nonempty destination is rejected.
func ImportPostgres(db *postgres.Store, dataDir string) error {
	catalog, err := readCatalog(filepath.Join(dataDir, "catalog.json"))
	if errors.Is(err, os.ErrNotExist) {
		catalog = emptyState()
	} else if err != nil {
		return err
	}
	updateUsage(nil, catalog, time.Now())
	id, err := diskID(dataDir)
	if err != nil {
		return err
	}
	return db.Tx(func(tx *sql.Tx) error {
		var occupied bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM steward.accounts) OR EXISTS(SELECT 1 FROM steward.catalog)").Scan(&occupied); err != nil {
			return err
		}
		if occupied {
			return errors.New("迁移目标已有数据，请使用空的 Steward 数据库")
		}
		if err := auth.ImportLegacyAccounts(tx, dataDir); err != nil {
			return err
		}
		if _, err := tx.Exec("INSERT INTO steward.catalog VALUES (true,1,$1)", id); err != nil {
			return err
		}
		if err := saveCatalog(tx, nil, catalog); err != nil {
			return fmt.Errorf("迁移目录: %w", err)
		}
		return nil
	})
}
