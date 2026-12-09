package platform

import (
	"maps"
	"time"
)

// DailyUsage records additions separately from growth. A deletion reduces the
// closing balance without changing the day on which the path first appeared.
type DailyUsage struct {
	AddedCount int   `json:"addedCount"`
	AddedBytes int64 `json:"addedBytes"`
	NetBytes   int64 `json:"netBytes"`
}
type usageHistory map[string]map[string]DailyUsage

var reportingZone = time.FixedZone("Asia/Shanghai", 8*60*60)

func seedUsage(st *State, now time.Time) usageHistory {
	h := usageHistory{}
	for id, files := range st.Files {
		days := map[string]DailyUsage{}
		for _, file := range files {
			at := file.CreatedAt
			if st.Buckets[id].Mode == "remote" && !file.DiscoveredAt.IsZero() {
				at = file.DiscoveredAt
			}
			if at.IsZero() || at.After(now) {
				at = now
			}
			day := at.In(reportingZone).Format(time.DateOnly)
			row := days[day]
			row.AddedCount++
			row.AddedBytes += file.Size
			row.NetBytes += file.Size
			days[day] = row
		}
		if len(days) > 0 {
			h[id] = days
		}
	}
	return h
}

// Compute from the last committed catalog, even when the caller retries the
// same draft. Audit-only commits share the previous immutable history.
func updateUsage(previous, next *State, now time.Time) {
	if previous == nil {
		if next.DailyUsage == nil {
			next.DailyUsage = seedUsage(next, now)
		}
		return
	}
	history := previous.DailyUsage
	if history == nil {
		history = seedUsage(previous, now)
	}
	next.DailyUsage = history
	day := now.In(reportingZone).Format(time.DateOnly)
	cloned := false
	for id := range next.Buckets {
		before := previous.Files[id]
		after := next.Files[id]
		var change DailyUsage
		for name, file := range after {
			old, had := before[name]
			if !had {
				change.AddedCount++
				change.AddedBytes += file.Size
			}
			change.NetBytes += file.Size - old.Size
		}
		for name, old := range before {
			if _, has := after[name]; !has {
				change.NetBytes -= old.Size
			}
		}
		if change == (DailyUsage{}) {
			continue
		}
		if !cloned {
			next.DailyUsage = maps.Clone(history)
			cloned = true
		}
		days := maps.Clone(history[id])
		if days == nil {
			days = map[string]DailyUsage{}
		}
		row := days[day]
		row.AddedCount += change.AddedCount
		row.AddedBytes += change.AddedBytes
		row.NetBytes += change.NetBytes
		days[day] = row
		next.DailyUsage[id] = days
	}
}

func usageTrend(st *State, bucketID string, days int, now time.Time) []dayUsage {
	history := st.DailyUsage
	if history == nil {
		history = seedUsage(st, now)
	}
	now = now.In(reportingZone)
	trend := make([]dayUsage, days)
	positions := map[string]int{}
	for i := range trend {
		date := now.AddDate(0, 0, i+1-days).Format(time.DateOnly)
		positions[date] = i
		trend[i].Date = date
	}
	var balance int64
	for id, rows := range history {
		if bucketID != "" && bucketID != id {
			continue
		}
		for date, r := range rows {
			if date < trend[0].Date {
				balance += r.NetBytes
				continue
			}
			if i, ok := positions[date]; ok {
				trend[i].Count += r.AddedCount
				trend[i].Bytes += r.AddedBytes
				trend[i].NetBytes += r.NetBytes
			}
		}
	}
	for i := range trend {
		balance += trend[i].NetBytes
		trend[i].TotalBytes = balance
	}
	return trend
}
