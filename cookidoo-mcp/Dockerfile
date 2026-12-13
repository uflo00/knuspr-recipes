# syntax=docker/dockerfile:1

FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim

WORKDIR /app
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    PYTHONUNBUFFERED=1 \
    PORT=8080

COPY pyproject.toml ./
RUN uv sync --no-dev

COPY *.py *.md ./

EXPOSE 8080

CMD ["uv", "run", "--no-sync", "python", "web.py"]
