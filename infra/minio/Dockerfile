# MinIO (community edition) — built from the official source repo.
#
# Why not `image: minio/minio`: MinIO retired its public Docker Hub image
# (hub.docker.com/v2/repositories/minio/minio -> 404, verified 2026-12-24;
# legacy dl.min.io binary URLs are 410 Gone; min.io/download now ships the
# enterprise AIStor only). The official README's remaining public path is
# "go install from source / build a Docker image".
#
# This builds the real MinIO binary (AGPL v3) from a shallow clone of
# github.com/minio/minio, on top of library images only (golang:alpine,
# alpine) — both pull cleanly on dev hosts whose registries block other
# namespaces. Local dev and CI build the same image (local ≡ CI).
#
# Tag convention: cms-minio:local (referenced by docker-compose.yml).
FROM golang:alpine AS build

# Pinned to an official release tag (reproducible builds); bump deliberately.
ARG MINIO_REF=RELEASE.2025-10-15T17-29-55Z

RUN apk add --no-cache git

RUN git clone --depth 1 --branch "${MINIO_REF}" https://github.com/minio/minio /src

WORKDIR /src

RUN CGO_ENABLED=0 go build -ldflags="-s -w" -o /out/minio .

FROM alpine:3.20

COPY --from=build /out/minio /usr/bin/minio

EXPOSE 9000 9001

ENTRYPOINT ["minio"]
CMD ["server", "/data", "--console-address", ":9001"]
