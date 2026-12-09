//go:build !linux && !darwin && !freebsd && !netbsd && !openbsd && !dragonfly

package main

import (
	"errors"
	"os"
)

func lockDataDir(string) (*os.File, error) {
	return nil, errors.New("当前 Steward 服务需要支持目录文件锁的 Linux、macOS 或 BSD 系统")
}
