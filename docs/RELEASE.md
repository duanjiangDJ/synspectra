# SynSpectra GitHub 标准发布流程

本项目通过 GitHub Actions（`.github/workflows/build.yml`）在推送 `v*` 标签后自动完成三端（Windows / macOS / Linux）构建并发布 GitHub Release。

## 发布步骤

1. **确认功能改动已提交且检查通过**
   ```powershell
   .\.venv\Scripts\python.exe -m compileall -q run_metrics.py metric_modules scripts
   npm run check
   npm run e2e
   ```

2. **执行一键版本升级与打标发布**
   ```powershell
   # 仅本地升级版本号并打 tag（检查无误后再手动推送）
   npm run release -- 1.3.0

   # 或一步完成升级版本号、提交、打 tag 并推送触发 GitHub Release
   npm run release -- 1.3.0 --push
   ```
   脚本会统一更新 `app/package.json`、`desktop/package.json` 和 `package-lock.json`，生成 `Bump version to X.Y.Z` 提交与 `vX.Y.Z` 附注标签。

3. **自动构建与发布**
   - 推送 `main` 与 `vX.Y.Z` 后，`.github/workflows/build.yml` 自动构建：
     - Windows：`SynSpectra-X.Y.Z-x64-Setup.exe`
     - macOS：`arm64` 与 `x64` `.dmg`
     - Linux：`.deb` 与 `.AppImage`
   - 全部构建通过后自动创建对应 GitHub Release，客户端内置更新器会自动识别并通过国内镜像加速拉取更新。

4. **（可选）附带离线资源包**
   ```powershell
   .\.venv\Scripts\python.exe scripts\pack_offline_bundle.py --data-dir .desktop-data --out-dir dist-bundles --pack all
   gh release upload v1.3.0 dist-bundles\*.zip
   ```
