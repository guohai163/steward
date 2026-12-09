package platform

import (
	"context"
	"encoding/xml"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
	"github.com/aws/smithy-go/encoding/httpbinding"
)

const emptyPayload = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

var s3HTTP = &http.Client{Timeout: 5 * time.Minute, CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}

func sendS3(ctx context.Context, b Bucket, method, key string, query url.Values, body io.Reader, size int64, hash string, headers http.Header) (*http.Response, error) {
	endpoint := b.Endpoint + "/" + httpbinding.EscapePath(b.PhysicalBucket, true)
	if key != "" {
		endpoint += "/" + httpbinding.EscapePath(key, false)
	}
	if len(query) > 0 {
		endpoint += "?" + strings.ReplaceAll(query.Encode(), "+", "%20")
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return nil, err
	}
	req.ContentLength = size
	req.Header.Set("Accept-Encoding", "identity")
	for k, vals := range headers {
		for _, v := range vals {
			req.Header.Add(k, v)
		}
	}
	req.Header.Set("X-Amz-Content-Sha256", hash)
	signer := v4.NewSigner(func(o *v4.SignerOptions) { o.DisableURIPathEscaping = true })
	err = signer.SignHTTP(ctx, aws.Credentials{AccessKeyID: b.AccessKey, SecretAccessKey: b.SecretKey}, req, hash, "s3", b.Region, time.Now().UTC())
	if err != nil {
		return nil, err
	}
	res, err := s3HTTP.Do(req)
	if err != nil {
		return nil, bad(502, "下游 S3 连接失败。")
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		res.Body.Close()
		if res.StatusCode == 412 {
			return nil, bad(409, "远程对象已存在或版本已变化，请重新索引。")
		}
		return nil, bad(502, fmt.Sprintf("下游 S3 返回 HTTP %d。", res.StatusCode))
	}
	return res, nil
}
func putRemote(ctx context.Context, b Bucket, f File, reader io.Reader) (string, error) {
	res, err := sendS3(ctx, b, http.MethodPut, f.Path, nil, reader, f.Size, f.Hash, http.Header{"Content-Type": {f.MIME}, "If-None-Match": {"*"}, "X-Amz-Meta-Sha256": {f.Hash}})
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	tag := res.Header.Get("ETag")
	if tag == "" {
		return "", bad(502, "远程写入响应缺少 ETag，请重新索引。")
	}
	return tag, nil
}
func openRemote(ctx context.Context, b Bucket, f File) (io.ReadCloser, error) {
	if f.ETag == "" {
		return nil, bad(409, "缺少远程对象版本，请重新索引。")
	}
	res, err := sendS3(ctx, b, http.MethodGet, f.Path, nil, nil, 0, emptyPayload, http.Header{"If-Match": {f.ETag}})
	if err != nil {
		return nil, err
	}
	if res.Header.Get("ETag") != f.ETag || res.ContentLength != f.Size {
		res.Body.Close()
		return nil, bad(409, "远程对象与快照不一致，请重新索引。")
	}
	return res.Body, nil
}

type s3Page struct {
	XMLName   xml.Name `xml:"ListBucketResult"`
	Encoding  string   `xml:"EncodingType"`
	Truncated bool     `xml:"IsTruncated"`
	Next      string   `xml:"NextContinuationToken"`
	Objects   []struct {
		Key          string
		Size         int64
		ETag         string
		LastModified time.Time
	} `xml:"Contents"`
}

func listPage(ctx context.Context, b Bucket, token string, limit int) (s3Page, error) {
	var page s3Page
	q := url.Values{"list-type": {"2"}, "encoding-type": {"url"}, "max-keys": {fmt.Sprint(limit)}}
	if token != "" {
		q.Set("continuation-token", token)
	}
	res, err := sendS3(ctx, b, http.MethodGet, "", q, nil, 0, emptyPayload, nil)
	if err != nil {
		return page, err
	}
	defer res.Body.Close()
	if err = xml.NewDecoder(io.LimitReader(res.Body, 12<<20)).Decode(&page); err != nil {
		return page, bad(502, "下游 S3 返回了无效的文件索引。")
	}
	return page, nil
}
func scanRemote(ctx context.Context, b Bucket) (map[string]File, error) {
	files := map[string]File{}
	visited := map[string]bool{}
	for token := ""; ; {
		page, err := listPage(ctx, b, token, 1000)
		if err != nil {
			return nil, err
		}
		for _, item := range page.Objects {
			key := item.Key
			if page.Encoding == "url" {
				key, err = url.PathUnescape(key)
				if err != nil {
					return nil, bad(502, "下游 S3 的文件名编码无效。")
				}
			}
			// Directory markers are not downloadable objects in the Steward logical namespace.
			if strings.HasSuffix(key, "/") || !validPath(key) {
				continue
			}
			if item.Size < 0 || item.ETag == "" || item.LastModified.IsZero() {
				return nil, bad(502, "下游索引缺少对象元数据。")
			}
			media := mime.TypeByExtension(path.Ext(key))
			if media == "" {
				media = "application/octet-stream"
			}
			files[key] = File{Path: key, Size: item.Size, MIME: media, ETag: item.ETag, CreatedAt: item.LastModified.UTC()}
		}
		if !page.Truncated {
			return files, nil
		}
		if page.Next == "" || visited[page.Next] {
			return nil, bad(502, "下游 S3 返回了无效的分页标记。")
		}
		visited[page.Next] = true
		token = page.Next
	}
}

func deleteRemoteIfMatch(ctx context.Context, b Bucket, f File, etag string) error {
	if etag == "" {
		return bad(409, "远程对象缺少版本标记。")
	}
	res, err := sendS3(ctx, b, http.MethodDelete, f.Path, nil, nil, 0, emptyPayload, http.Header{"If-Match": {etag}})
	if err == nil {
		res.Body.Close()
	}
	return err
}
