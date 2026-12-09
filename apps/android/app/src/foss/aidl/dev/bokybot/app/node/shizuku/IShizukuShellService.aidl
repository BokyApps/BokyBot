package dev.bokybot.app.node.shizuku;

interface IShizukuShellService {
    void destroy() = 16777114;
    int getUid() = 1;
    String execCommand(String command, String cwd, long timeoutMs, int maxOutputBytes) = 2;
    byte[] captureScreenPng() = 3;
}
