package auth

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"steward/internal/postgres"
)

const accountColumns = "id,email,name,role,enabled,totp,salt,password_hash,iterations,totp_seed,last_step,recovery_hashes"

func OpenPostgres(db *postgres.Store, secureCookies bool) (*Store, error) {
	s := newStore(secureCookies)
	s.pg = db
	err := db.Tx(func(tx *sql.Tx) error {
		rows, err := tx.Query("SELECT " + accountColumns + " FROM steward.accounts")
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var a account
			var recovery []byte
			if err := rows.Scan(&a.ID, &a.Email, &a.Name, &a.Role, &a.Enabled, &a.TOTP, &a.Salt, &a.Hash, &a.Iterations, &a.Seed, &a.LastStep, &recovery); err != nil {
				return err
			}
			if err := json.Unmarshal(recovery, &a.RecoveryHashes); err != nil {
				return err
			}
			if len(a.Seed) < 16 || len(a.Hash) != 32 || len(a.Salt) < 16 || a.Iterations != passwordIterations {
				return errors.New("数据库账户记录无效")
			}
			s.accounts[a.Email] = a
		}
		return rows.Err()
	})
	return s, err
}

func insertAccount(tx *sql.Tx, a account) error {
	recovery, err := json.Marshal(a.RecoveryHashes)
	if err != nil {
		return err
	}
	_, err = tx.Exec("INSERT INTO steward.accounts ("+accountColumns+") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)", a.ID, a.Email, a.Name, a.Role, a.Enabled, a.TOTP, a.Salt, a.Hash, a.Iterations, a.Seed, a.LastStep, recovery)
	return err
}

// ImportLegacyAccounts shares the catalog import transaction. IDs, password
// verifiers and consumed TOTP steps are copied without reissuing credentials.
func ImportLegacyAccounts(tx *sql.Tx, dataDir string) error {
	s, err := Open(dataDir, false)
	if err != nil {
		return err
	}
	admin := false
	for _, a := range s.accounts {
		if a.Role == "admin" && a.Enabled {
			admin = true
		}
		if err := insertAccount(tx, a); err != nil {
			return err
		}
	}
	if !admin {
		return errors.New("旧账户库缺少启用的管理员")
	}
	return nil
}

func (s *Store) savePostgres(a account) error {
	old, exists := s.accounts[a.Email]
	if !exists {
		for _, candidate := range s.accounts {
			if a.ID == candidate.ID {
				old = candidate
				exists = true
				break
			}
		}
	}
	err := s.pg.Tx(func(tx *sql.Tx) error {
		if !exists {
			return insertAccount(tx, a)
		}
		recovery, err := json.Marshal(a.RecoveryHashes)
		if err != nil {
			return err
		}
		res, err := tx.Exec("UPDATE steward.accounts SET name=$1,role=$2,enabled=$3,totp=$4,salt=$5,password_hash=$6,iterations=$7,totp_seed=$8,last_step=$9, email=$12, recovery_hashes=$13 WHERE id=$10 AND last_step=$11", a.Name, a.Role, a.Enabled, a.TOTP, a.Salt, a.Hash, a.Iterations, a.Seed, a.LastStep, a.ID, old.LastStep, a.Email, recovery)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err == nil && n != 1 {
			return errors.New("账户状态已经改变，请重新加载")
		}
		return err
	})
	if err != nil {
		return fmt.Errorf("%w: %w", errStorage, err)
	}
	if exists && old.Email != a.Email {
		delete(s.accounts, old.Email)
	}
	s.accounts[a.Email] = a
	return nil
}
