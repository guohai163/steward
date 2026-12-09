package platform

import (
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
)

func (s *Server) registerS3(mux *http.ServeMux) { mux.HandleFunc("/s3/", s.serveS3) }

type sigFields struct {
	id, region, headers, signature string
	at                             time.Time
}

func parseSig(r *http.Request, now time.Time) (sigFields, error) {
	var sig sigFields
	invalid := bad(403, "无效的 S3 签名。")
	authorization, ok := strings.CutPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 ")
	if !ok {
		return sig, invalid
	}
	fields := map[string]string{}
	for _, field := range strings.Split(authorization, ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(field), "=")
		if !ok || fields[k] != "" || v == "" {
			return sig, invalid
		}
		fields[k] = v
	}
	scope := strings.Split(fields["Credential"], "/")
	if len(fields) != 3 || len(scope) != 5 || scope[2] == "" || scope[3] != "s3" || scope[4] != "aws4_request" {
		return sig, invalid
	}
	raw := r.Header.Get("X-Amz-Date")
	at, err := time.Parse("20060102T150405Z", raw)
	if err != nil || scope[1] != at.Format("20060102") || now.Sub(at) > 15*time.Minute || at.Sub(now) > 15*time.Minute {
		return sig, invalid
	}
	sig = sigFields{id: scope[0], region: scope[2], headers: fields["SignedHeaders"], signature: fields["Signature"], at: at}
	names := strings.Split(sig.headers, ";")
	if !slices.Contains(names, "host") || !slices.Contains(names, "x-amz-date") || !slices.IsSorted(names) || len(sig.signature) != 64 {
		return sig, invalid
	}
	return sig, nil
}

func verifySig(r *http.Request, sig sigFields, secret string) error {
	invalid := bad(403, "无效的 S3 签名。")
	payload := r.Header.Get("X-Amz-Content-Sha256")
	if len(r.Header.Values("X-Amz-Date")) != 1 || len(r.Header.Values("X-Amz-Content-Sha256")) != 1 {
		return invalid
	}
	if r.Method == "PUT" {
		raw, err := hex.DecodeString(payload)
		if err != nil || len(raw) != 32 || payload != strings.ToLower(payload) {
			return bad(400, "上传需要完整的 SHA-256 内容签名。")
		}
	} else if payload != digest("") && payload != "UNSIGNED-PAYLOAD" {
		return invalid
	}
	copy := r.Clone(r.Context())
	copy.Header = make(http.Header)
	copy.ContentLength = -1
	for _, name := range strings.Split(sig.headers, ";") {
		switch name {
		case "host":
		case "content-length":
			copy.ContentLength = r.ContentLength
		default:
			values := r.Header.Values(name)
			if len(values) == 0 || strings.ToLower(name) != name {
				return invalid
			}
			copy.Header[http.CanonicalHeaderKey(name)] = slices.Clone(values)
		}
	}
	creds := aws.Credentials{AccessKeyID: sig.id, SecretAccessKey: secret}
	if err := v4.NewSigner().SignHTTP(r.Context(), creds, copy, payload, "s3", sig.region, sig.at, func(o *v4.SignerOptions) { o.DisableURIPathEscaping = true }); err != nil {
		return invalid
	}
	match, err := parseSig(copy, sig.at)
	if err != nil || match.headers != sig.headers || subtle.ConstantTimeCompare([]byte(match.signature), []byte(sig.signature)) != 1 {
		return invalid
	}
	return nil
}

func (s *Server) s3Key(r *http.Request, bucket string) (Key, error) {
	sig, err := parseSig(r, time.Now())
	if err != nil {
		return Key{}, err
	}
	s.mu.Lock()
	key, ok := s.state.Keys[sig.id]
	secret := s.state.S3Secrets[sig.id]
	name := s.state.Buckets[key.BucketID].Name
	s.mu.Unlock()
	if !ok || key.Protocol != "s3" || secret == "" {
		return Key{}, bad(403, "无效的 S3 Key。")
	}
	if err = verifySig(r, sig, secret); err != nil {
		return Key{}, err
	}
	if name != bucket {
		return key, bad(403, "桶不在此 Key 的授权范围内。")
	}
	return key, nil
}

func s3Failure(w http.ResponseWriter, err error) {
	var he *httpError
	if !errors.As(err, &he) {
		he = &httpError{500, "服务处理失败。"}
	}
	code := map[int]string{400: "InvalidRequest", 401: "AccessDenied", 403: "AccessDenied", 404: "NoSuchKey", 409: "Conflict", 413: "EntityTooLarge", 415: "InvalidRequest", 422: "InvalidRequest", 501: "NotImplemented", 502: "InternalError", 503: "ServiceUnavailable"}[he.status]
	if code == "" {
		code = "InternalError"
	}
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(he.status)
	_ = xml.NewEncoder(w).Encode(struct {
		XMLName       xml.Name `xml:"Error"`
		Code, Message string
	}{Code: code, Message: he.message})
}

func (s *Server) serveS3(w http.ResponseWriter, r *http.Request) {
	bucket, object, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/s3/"), "/")
	key, err := s.s3Key(r, bucket)
	ev := event(r, key.OwnerID, "s3."+strings.ToLower(r.Method), object, key.ID)
	block := func(reason error) {
		if key.ID == "" {
			ev.Action, ev.Target = "s3.denied", "S3"
		}
		s.mu.Lock()
		reason = s.rejectLocked(ev, reason)
		s.mu.Unlock()
		s3Failure(w, reason)
	}
	if err != nil {
		block(err)
		return
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		block(bad(400, "无效的查询参数。"))
		return
	}
	if r.Method == "GET" && object == "" && q.Get("list-type") == "2" {
		if err = s.listS3(w, r, key, ev, q); err != nil {
			block(err)
		}
		return
	}
	if len(q) != 0 && !(len(q) == 1 && len(q["x-id"]) == 1) {
		block(bad(501, "不支持此 S3 子资源操作。"))
		return
	}
	if object == "" || !validPath(object) {
		block(bad(400, "请选择有效的桶内对象路径。"))
		return
	}
	t := ticket{ticketRequest: ticketRequest{KeyID: key.ID, Path: object, Protocol: "s3"}}
	if r.Method == "PUT" {
		t.Operation = "upload"
	} else if r.Method == "GET" || r.Method == "HEAD" {
		t.Operation = "download"
	} else {
		block(bad(501, "不支持此 S3 操作。"))
		return
	}
	if r.Header.Get("X-Amz-Copy-Source") != "" || r.Header.Get("X-Amz-Acl") != "" || r.Header.Get("Range") != "" || r.Header.Get("If-Match") != "" || r.Header.Get("If-None-Match") != "" {
		block(bad(501, "不支持该条件、复制、ACL 或分段操作。"))
		return
	}
	s.mu.Lock()
	_, err = s.authorize(s.state, t.ticketRequest)
	s.mu.Unlock()
	if err != nil {
		block(err)
		return
	}
	if t.Operation == "upload" {
		f, err := s.receiveUpload(r.Context(), r.Body, ev, t, r.Header.Get("X-Amz-Content-Sha256"))
		if err != nil {
			s3Failure(w, err)
			return
		}
		w.Header().Set("ETag", s3ETag(f))
		w.WriteHeader(200)
		return
	}
	body, f, err := s.openData(r.Context(), ev, t)
	if err != nil {
		s3Failure(w, err)
		return
	}
	defer body.Close()
	w.Header().Set("ETag", s3ETag(f))
	w.Header().Set("Last-Modified", f.CreatedAt.UTC().Format(http.TimeFormat))
	w.Header().Set("Content-Type", f.MIME)
	w.Header().Set("Content-Length", strconv.FormatInt(f.Size, 10))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": path.Base(f.Path)}))
	if r.Method == "GET" {
		if _, err := io.Copy(w, body); err != nil {
			s.interruptedDownload(ev, "s3.download.interrupted")
		}
	}
}

// Locally inspected objects use their immutable SHA-256. Remote index entries
// may only have the downstream entity tag; preserve its quoted opaque value.
func s3ETag(f File) string {
	if f.Hash != "" {
		return objectETag(f)
	}
	return strconv.Quote(strings.Trim(f.ETag, "\""))
}

// An indexed object can have a downstream ETag before it has a local SHA-256.
func objectETag(f File) string {
	if f.Hash != "" {
		return strconv.Quote(f.Hash)
	}
	return f.ETag
}

type s3Item struct {
	Key          string
	LastModified time.Time
	ETag         string
	Size         int64
	StorageClass string
}
type s3Directory struct{ Prefix string }
type s3Listing struct {
	XMLName               xml.Name `xml:"http://s3.amazonaws.com/doc/2006-03-01/ ListBucketResult"`
	Name, Prefix          string
	Delimiter             string `xml:",omitempty"`
	EncodingType          string `xml:",omitempty"`
	MaxKeys, KeyCount     int
	IsTruncated           bool
	NextContinuationToken string `xml:",omitempty"`
	Contents              []s3Item
	CommonPrefixes        []s3Directory
}

func (s *Server) listS3(w http.ResponseWriter, r *http.Request, key Key, ev Event, q url.Values) error {
	for k, v := range q {
		if !slices.Contains([]string{"list-type", "prefix", "delimiter", "max-keys", "encoding-type", "start-after", "continuation-token", "fetch-owner", "x-id"}, k) || len(v) != 1 {
			return bad(400, "无效的列表参数。")
		}
	}
	max := 1000
	if raw := q.Get("max-keys"); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 0 {
			return bad(400, "max-keys 必须为非负整数。")
		}
		max = min(1000, v)
	}
	after := q.Get("start-after")
	if tok := q.Get("continuation-token"); tok != "" {
		b, err := base64.RawURLEncoding.DecodeString(tok)
		if err != nil {
			return bad(400, "无效的分页令牌。")
		}
		after = string(b)
	}
	prefix, delimiter := q.Get("prefix"), q.Get("delimiter")
	encoding := q.Get("encoding-type")
	if encoding != "" && encoding != "url" {
		return bad(400, "无效的编码类型。")
	}
	s.mu.Lock()
	// Recheck account, key lifetime and direct/group grants before reading the index.
	probe := "_"
	if key.Prefix != "" {
		probe = key.Prefix + "/_"
	}
	active, err := s.authorize(s.state, ticketRequest{KeyID: key.ID, Protocol: "s3", Operation: "download", Path: probe})
	if err != nil {
		s.mu.Unlock()
		return err
	}
	bucket := s.state.Buckets[active.BucketID]
	out := s3Listing{Name: bucket.Name, Prefix: prefix, Delimiter: delimiter, EncodingType: encoding, MaxKeys: max}
	encode := func(s string) string {
		if encoding == "url" {
			return strings.ReplaceAll(url.QueryEscape(s), "+", "%20")
		}
		return s
	}
	out.Prefix = encode(prefix)
	out.Delimiter = encode(delimiter)
	scope := active.Prefix
	if scope != "" {
		scope += "/"
	}
	if prefix != "" && scope != "" && !strings.HasPrefix(prefix, scope) && !strings.HasPrefix(scope, prefix) {
		s.mu.Unlock()
		return bad(403, "前缀超出 Key 授权范围。")
	}
	files := s.state.Files[bucket.ID]
	// Group prefixes and files share the same sorted page boundary.
	names := make([]string, 0, len(files))
	dirs := map[string]bool{}
	for name := range files {
		if !strings.HasPrefix(name, scope) || !strings.HasPrefix(name, prefix) {
			continue
		}
		if delimiter != "" {
			rest := name[len(prefix):]
			if index := strings.Index(rest, delimiter); index >= 0 {
				name = prefix + rest[:index+len(delimiter)]
				if dirs[name] {
					continue
				}
				dirs[name] = true
			}
		}
		if name > after {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	out.IsTruncated = max > 0 && len(names) > max
	names = names[:min(max, len(names))]
	out.KeyCount = len(names)
	for _, name := range names {
		if dirs[name] {
			out.CommonPrefixes = append(out.CommonPrefixes, s3Directory{encode(name)})
		} else {
			f := files[name]
			out.Contents = append(out.Contents, s3Item{encode(name), f.CreatedAt, s3ETag(f), f.Size, "STANDARD"})
		}
	}
	if out.IsTruncated {
		out.NextContinuationToken = base64.RawURLEncoding.EncodeToString([]byte(names[len(names)-1]))
	}
	ev.Action = "s3.list"
	ev.Target = bucket.Name + "/" + prefix
	ev.Detail = fmt.Sprintf("返回 %d 项", out.KeyCount)
	err = s.recordLocked(ev)
	s.mu.Unlock()
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/xml")
	return xml.NewEncoder(w).Encode(out)
}
