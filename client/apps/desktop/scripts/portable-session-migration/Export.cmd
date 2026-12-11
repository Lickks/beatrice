@echo off
setlocal
chcp 65001 >nul
pushd "%~dp0"
"runtime\node.exe" --disable-warning=ExperimentalWarning "migration.mjs" export
pause
popd
