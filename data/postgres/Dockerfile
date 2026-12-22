# Keep the existing Alpine server and data directory on the same major.
ARG POSTGRES_IMAGE=postgres:17-alpine@sha256:18cfe3ef5e6815560c98237d6216d1e5119702fb0f3894c8785dd58b8bbe5d73
FROM ${POSTGRES_IMAGE} AS extension
# pgvector v1.0.0, built against this server's headers.
ADD --checksum=sha256:da29e434fa3eca443878bd6f7995b1ed9479130185a83d5e8dd7214e940dc247 https://codeload.github.com/pgvector/pgvector/tar.gz/5ffa949c3f286ec8fe3b37ec4c17dd24d2522afc /tmp/vector.tar.gz
WORKDIR /tmp/vector
# On arm64, pgvector needs FLT16_MAX: Alpine's float.h lacks it, the compiler knows its value.
RUN apk add --no-cache build-base \
    && tar -xzf /tmp/vector.tar.gz --strip-components=1 \
    && make OPTFLAGS="" with_llvm=no PG_CPPFLAGS="-DFLT16_MAX=__FLT16_MAX__" \
    && make OPTFLAGS="" with_llvm=no install DESTDIR=/extension

FROM ${POSTGRES_IMAGE}
# Each project enables the extension only in its own database.
COPY --from=extension /extension/usr/local/ /usr/local/
