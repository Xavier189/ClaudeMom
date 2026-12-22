# Responses 的 WebP 转换器

网关直接运行仓库内的 `runtime/webp-codec.wasm`。模块由此目录的 Rust 源码和锁定依赖构建，无主机导入。常规应用构建无需安装 WebAssembly 工具链。

仅在发送内嵌 WebP 时加载。每张图使用独立的 WebAssembly 实例，输出质量为 90 的 JPEG。透明像素以白色为底，动画取首帧。转换仅在内存中进行，相同图片只在单次请求内复用。单图限制为 16,777,216 像素，单个实例内存上限为 256 MiB。每个请求最多处理 512 个 WebP 引用，去重后总计不超过 67,108,864 像素。转换前后请求体均限制为 32 MiB。

在仓库根目录使用 Rust 1.100.0 重建并核对模块。

```sh
rustup target add wasm32-unknown-unknown
sh crates/claude-local/webp-codec/build.sh
git diff --exit-code -- crates/claude-local/runtime/webp-codec.wasm
node --test crates/claude-local/runtime/{responses,gateway,gateway-only,attachments}.test.mjs
```

依赖许可见 [NOTICE.txt](NOTICE.txt)，也嵌入模块的 `claudemom.notices` 自定义区段。

This software is based in part on the work of the Independent JPEG Group.
