# 预置的 codex 二进制放这里（gitignore），Dockerfile 命中就跳过 GitHub 下载。
# 文件名固定 codex-x86_64-unknown-linux-musl.tar.gz，版本由 Dockerfile 的
# CODEX_SHA256 校验——换版本时同时替换文件与 sha256。
