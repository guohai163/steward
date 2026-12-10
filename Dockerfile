# syntax=docker/dockerfile:1

FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS web-build
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
COPY docs/assets/steward-icon.svg /src/docs/assets/steward-icon.svg
RUN npm run build

FROM --platform=$BUILDPLATFORM golang:1.26-bookworm AS go-build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd/ ./cmd/
COPY internal/ ./internal/
ARG TARGETOS
ARG TARGETARCH
RUN CGO_ENABLED=0 GOOS="$TARGETOS" GOARCH="$TARGETARCH" \
    go build -trimpath -o /out/steward ./cmd/steward

FROM alpine:3.23
RUN apk add --no-cache ca-certificates tzdata \
    && addgroup -g 10001 steward \
    && adduser -D -H -u 10001 -G steward steward \
    && install -d -m 0700 -o steward -g steward /var/lib/steward/data
COPY --from=go-build /out/steward /usr/local/bin/steward
COPY --from=web-build /src/web/dist/ /opt/steward/web/
USER steward
EXPOSE 8080
ENTRYPOINT ["steward"]
CMD ["serve", "-container", "-addr", "0.0.0.0:8080", "-data", "/var/lib/steward/data", "-web", "/opt/steward/web"]
