package platform

import (
	"testing"
	"time"
)

func TestUsageTrendPreservesDailyBalanceAndAdditions(t *testing.T) {
	// The two commits fall on the same UTC day on opposite sides of Shanghai midnight.
	first := time.Date(2026, 12, 9, 15, 59, 0, 0, time.UTC)
	second := first.Add(2 * time.Minute)
	empty := emptyState()
	empty.Buckets["remote"] = Bucket{ID: "remote", Mode: "remote"}
	empty.Buckets["local"] = Bucket{ID: "local", Mode: "local"}
	dayOne := *empty
	dayOne.Files = map[string]map[string]File{
		"remote": {"a": {Size: 100}, "b": {Size: 20}},
		"local":  {"l": {Size: 8}},
	}
	updateUsage(empty, &dayOne, first)
	dayTwo := dayOne
	dayTwo.Files = map[string]map[string]File{
		"remote": {"a": {Size: 80}, "c": {Size: 10}},
		"local":  dayOne.Files["local"],
	}
	// A retry from the same committed state must compute the same daily values.
	updateUsage(&dayOne, &dayTwo, second)
	updateUsage(&dayOne, &dayTwo, second)
	remote := usageTrend(&dayTwo, "remote", 2, second)
	if remote[0] != (dayUsage{Date: "2026-12-09", Count: 2, Bytes: 120, NetBytes: 120, TotalBytes: 120}) ||
		remote[1] != (dayUsage{Date: "2026-12-10", Count: 1, Bytes: 10, NetBytes: -30, TotalBytes: 90}) {
		t.Fatalf("incorrect remote history: %+v", remote)
	}
	all := usageTrend(&dayTwo, "", 1, second)[0]
	if all.TotalBytes != 98 || all.Count != 1 || all.Bytes != 10 {
		t.Fatalf("wrong cross-bucket closing balance for shorter window: %+v", all)
	}
	old := usageTrend(&dayOne, "remote", 1, second)[0]
	if old.Count != 0 || old.NetBytes != 0 || old.TotalBytes != 120 {
		t.Fatalf("commit modified the previous snapshot: %+v", old)
	}
}
