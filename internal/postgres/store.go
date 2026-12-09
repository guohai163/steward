// Package postgres owns the database session for a single active Steward server.
package postgres

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	_ "github.com/jackc/pgx/v5/stdlib"
)

//go:embed schema.sql
var schema string

type Store struct {
	db              *sql.DB
	conn            *sql.Conn
	mu              sync.Mutex
	commitUncertain bool
}

func Open(ctx context.Context, dsn string) (*Store, error) {
	if dsn == "" {
		return nil, errors.New("请配置 STEWARD_DATABASE_URL 指向专用 PostgreSQL 数据库")
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return nil, errors.New("PostgreSQL 连接参数无效")
	}
	deadline, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	conn, err := db.Conn(deadline)
	if err != nil {
		db.Close()
		return nil, errors.New("无法连接 PostgreSQL，请检查地址、身份验证和数据库名")
	}
	s := &Store{db: db, conn: conn}
	var ok bool
	if err = conn.QueryRowContext(deadline, "SELECT pg_try_advisory_lock(1915753061, 1)").Scan(&ok); err != nil || !ok {
		s.Close()
		if err != nil {
			return nil, err
		}
		return nil, errors.New("此 PostgreSQL 数据库已由其他 Steward 进程使用")
	}
	err = s.Tx(func(tx *sql.Tx) error { _, err := tx.Exec(schema); return err })
	if err != nil {
		s.Close()
		return nil, err
	}
	return s, nil
}

// ErrCommitUnknown requires a restart to reload the database's authoritative state.
var ErrCommitUnknown = errors.New("无法确认 PostgreSQL 提交结果，需要重启服务以恢复目录状态")

func (s *Store) Writable() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.commitUncertain {
		return ErrCommitUnknown
	}
	return nil
}

// Only a confirmed rollback or a command that never left the client can be
// compensated. A lost COMMIT reply can leave a durable transaction behind.
func rollbackConfirmed(err error) bool {
	if errors.Is(err, pgx.ErrTxCommitRollback) || errors.Is(err, sql.ErrTxDone) || pgconn.SafeToRetry(err) {
		return true
	}
	var e *pgconn.PgError
	if !errors.As(err, &e) {
		return false
	}
	return (e.SeverityUnlocalized == "ERROR" || e.Severity == "ERROR") && !strings.HasPrefix(e.Code, "08") && e.Code != "40003"
}

func (s *Store) Close() { s.conn.Close(); s.db.Close() }

// All transactions use the same pinned connection that holds the advisory lock.
// A disconnected server cannot reconnect and write from an obsolete snapshot.
func (s *Store) Tx(fn func(*sql.Tx) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.commitUncertain {
		return ErrCommitUnknown
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	tx, err := s.conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = fn(tx); err != nil {
		return err
	}
	err = tx.Commit()
	if err != nil && !rollbackConfirmed(err) {
		s.commitUncertain = true
		return ErrCommitUnknown
	}
	return err
}
