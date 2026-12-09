//go:build linux || darwin || freebsd || netbsd || openbsd || dragonfly

package main

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

// Lock the directory inode itself, so a process crash releases the lock without
// requiring manual deletion of a sentinel that might belong to a live server.
func lockDataDir(path string) (*os.File, error) {
	if err := os.MkdirAll(path, 0700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	if info.Mode().Perm()&0077 != 0 {
		f.Close()
		return nil, fmt.Errorf("数据目录 %s 需设置为仅所有者可访问（0700）", path)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, errors.New("数据目录已由其他 Steward 进程使用")
		}
		return nil, err
	}
	return f, nil
}
