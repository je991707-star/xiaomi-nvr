# 編譯階段固定跑在建置機的平台，交叉編譯到目標平台：多平台建置時不用模擬執行 Go
FROM --platform=$BUILDPLATFORM golang:1.27-alpine AS build
ARG TARGETOS TARGETARCH
WORKDIR /src
COPY app/ .
# 每次建置都跑單元測試，測試沒過就不會產生映像
RUN go vet ./... && go test ./... &&     CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w" -o /nvr .

FROM alpine:3.25

RUN apk add --no-cache samba samba-client s6-overlay ffmpeg tzdata

COPY rootfs/ /
COPY --from=build /nvr /usr/local/bin/nvr
RUN chmod +x /usr/local/bin/entrypoint /etc/s6-overlay/scripts/* /etc/s6-overlay/s6-rc.d/*/run

# S6_KEEP_ENV：服務腳本直接看得到 compose 的環境變數；初始化失敗就讓容器停下來
ENV TZ=Asia/Taipei \
    S6_KEEP_ENV=1 \
    S6_BEHAVIOUR_IF_STAGE2_FAILS=2 \
    S6_CMD_WAIT_FOR_SERVICES_MAXTIME=0

EXPOSE 139 445 8080
HEALTHCHECK --interval=1m --timeout=5s CMD wget -qO- http://127.0.0.1:8080/api/health >/dev/null || exit 1
# entrypoint 解析 dperson/samba 參數（有的話）後 exec /init
ENTRYPOINT ["/usr/local/bin/entrypoint"]
