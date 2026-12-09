package platform

import (
	"bytes"
	"encoding/hex"
	"errors"
	"net/http"
	"reflect"
	"strings"

	"steward/internal/objects"
)

// checkKey evaluates the supplied sample on the same policy as a transfer,
// without a storage write, and records the decision under the owner's Key.
func (s *Server) checkKey(w http.ResponseWriter, r *http.Request) {
	actor, ok := s.auth.Require(w, r, false)
	if !ok {
		return
	}
	var in struct{ Protocol, Path, Operation, HeaderHex, Text string }
	if err := decode(r, &in); err != nil {
		fail(w, err)
		return
	}
	if in.Protocol != "post" && in.Protocol != "s3" {
		fail(w, bad(400, "请选择要验证的接入协议。"))
		return
	}
	req := ticketRequest{KeyID: r.PathValue("id"), Operation: in.Operation, Path: in.Path, Protocol: in.Protocol}
	s.mu.Lock()
	k, exists := s.state.Keys[req.KeyID]
	if !exists || k.OwnerID != actor.ID {
		s.mu.Unlock()
		fail(w, bad(404, "Key 不存在。"))
		return
	}
	var plan AIPlan
	var rules []objects.HeaderRule
	_, err := s.authorize(s.state, req)
	if err == nil && req.Operation == "upload" {
		if k.Inspection == "ai" {
			plan, err = selectedAI(s.state, k.PromptIDs)
		} else {
			rules, err = headers(s.state, k.RuleIDs)
		}
	}
	if err == nil && req.Operation == "download" {
		if _, ok := s.state.Files[k.BucketID][req.Path]; !ok {
			err = bad(404, "文件不存在或未放行。")
		}
	}
	s.mu.Unlock()
	var body []byte
	if err == nil && req.Operation == "upload" {
		if plan != nil {
			body = []byte(in.Text)
		} else {
			body, err = hex.DecodeString(strings.Join(strings.Fields(in.HeaderHex), ""))
			if err != nil {
				err = bad(400, "文件头须为完整十六进制字节。")
			}
		}
		if err == nil {
			var staged *objects.Staged
			staged, err = s.blobs.Stage(r.Context(), bytes.NewReader(body), s.maxUpload)
			if err == nil {
				defer staged.Discard()
				if plan != nil {
					_, err = plan.Inspect(r.Context(), staged)
				} else {
					_, err = staged.InspectHeaders(rules)
					if errors.Is(err, objects.ErrRejected) {
						err = bad(422, "样本未匹配已选文件头。")
					}
				}
			}
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err == nil {
		var current Key
		current, err = s.authorize(s.state, req)
		if err == nil && req.Operation == "upload" {
			if current.Inspection != k.Inspection {
				err = bad(409, "审核配置已变更，请重试。")
			} else if plan != nil {
				now, e := selectedAI(s.state, current.PromptIDs)
				if e != nil || !reflect.DeepEqual(now, plan) {
					err = bad(409, "审核配置已变更，请重试。")
				}
			} else {
				now, e := headers(s.state, current.RuleIDs)
				if e != nil || !reflect.DeepEqual(now, rules) {
					err = bad(409, "审核配置已变更，请重试。")
				}
			}
		}
	}
	ev := event(r, actor.ID, "key.check."+req.Operation, req.Path, k.ID)
	ev.Detail = "权限与所选策略验证通过。"
	if err != nil {
		ev.Result = "blocked"
		ev.Detail = "样本验证失败。"
		var he *httpError
		if errors.As(err, &he) {
			ev.Detail = he.message
		}
	}
	if err = s.recordLocked(ev); err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, 200, map[string]string{"result": ev.Result, "detail": ev.Detail})
}
