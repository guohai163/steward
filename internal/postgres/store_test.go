package postgres

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"io"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

type testConnector struct {
	failure error
	starts  int
}

func (c *testConnector) Connect(context.Context) (driver.Conn, error) { return c, nil }
func (c *testConnector) Driver() driver.Driver                        { return c }
func (c *testConnector) Open(string) (driver.Conn, error)             { return c, nil }
func (c *testConnector) Prepare(string) (driver.Stmt, error)          { return nil, errors.New("not used") }
func (c *testConnector) Close() error                                 { return nil }
func (c *testConnector) Begin() (driver.Tx, error)                    { c.starts++; return c, nil }
func (c *testConnector) Commit() error                                { return c.failure }
func (c *testConnector) Rollback() error                              { return nil }

func TestCommitOutcome(t *testing.T) {
	for _, tc := range []struct {
		name    string
		failure error
		unknown bool
	}{
		{"lost reply", io.ErrUnexpectedEOF, true},
		{"driver connection gone", driver.ErrBadConn, true},
		{"deadline returned by commit", context.DeadlineExceeded, true},
		{"server outcome unknown", &pgconn.PgError{Severity: "ERROR", Code: "40003"}, true},
		{"backend terminated", &pgconn.PgError{Severity: "FATAL", Code: "57P01"}, true},
		{"deferred constraint", &pgconn.PgError{Severity: "ERROR", Code: "23503"}, false},
		{"explicit rollback", pgx.ErrTxCommitRollback, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := &testConnector{failure: tc.failure}
			db := sql.OpenDB(c)
			conn, err := db.Conn(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			s := &Store{db: db, conn: conn}
			defer s.Close()
			update := func(*sql.Tx) error { return nil }
			err = s.Tx(update)
			if err == nil || errors.Is(err, ErrCommitUnknown) != tc.unknown {
				t.Fatalf("unexpected commit error: %v", err)
			}
			if errors.Is(s.Writable(), ErrCommitUnknown) != tc.unknown {
				t.Fatal("unexpected snapshot state")
			}
			c.failure = nil
			if tc.unknown {
				if !errors.Is(s.Tx(func(*sql.Tx) error { t.Fatal("used stale transaction"); return nil }), ErrCommitUnknown) || c.starts != 1 {
					t.Fatal("did not latch uncertain commit")
				}
			} else if err := s.Tx(update); err != nil {
				t.Fatal("confirmed rollback poisoned store", err)
			}
		})
	}
}

func TestConnectionFailureRedactsDSN(t *testing.T) {
	const password = "test-placeholder-credential"
	_, err := Open(t.Context(), "postgres://nobody:"+password+"@localhost:invalid/steward")
	if err == nil || strings.Contains(err.Error(), password) {
		t.Fatal("connection parse error includes credential")
	}
}
