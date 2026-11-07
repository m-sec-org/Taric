FROM gcr.io/distroless/static-debian12@sha256:2d3f4b5a7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef01
USER 65532:65532
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/ez-buddy-worker"]
