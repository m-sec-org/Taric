FROM node:24-alpine@sha256:06d7adf3e0ef61a13f1d28682726366f97a15aa1888c934d3ecec86c33918b53

COPY --chmod=0555 deploy/worker-entrypoint.mjs /usr/local/bin/ez-buddy-worker
USER 65532:65532
WORKDIR /workspace
ENTRYPOINT ["node", "/usr/local/bin/ez-buddy-worker"]
