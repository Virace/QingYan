const { loadConfig } = require("../dist/config/load-config.js");
const { DEFAULT_PUBLIC_PATH } = require("../dist/config/public-path.js");
const {
	resolveMinimalInstallConfig,
} = require("../dist/modules/install/minimal-config.js");

async function probe(expected) {
	const minimal = resolveMinimalInstallConfig();
	let server = minimal;
	if (expected !== "install") {
		try {
			server = (await loadConfig(minimal.configPath)).server;
		} catch (error) {
			// 损坏的配置走恢复入口，监听端口来自环境，挂载路径使用默认值。
			if (error.code !== "ENOENT") {
				server = { ...minimal, publicPath: DEFAULT_PUBLIC_PATH };
			}
		}
	}

	const host = server.host === "::1" ? "[::1]" : "127.0.0.1";
	const base = `http://${host}:${server.port}${server.publicPath}`;
	const options = { redirect: "error", signal: AbortSignal.timeout(4000) };
	const response = await fetch(`${base}/healthz`, options);
	if (!response.ok) return false;
	const { status, mode } = await response.json();
	if (status !== "ok") return false;
	// 正常模式的 /healthz 已由服务端执行 PostgreSQL 探测。
	if (mode === "normal") {
		return (
			expected === "normal" && process.env.QINGYAN_DATABASE_MODE !== "none"
		);
	}
	if (mode === "install" && expected === "install") {
		const page = await fetch(`${base}/admin/install`, options);
		return page.ok && page.headers.get("content-type")?.includes("text/html");
	}
	if (mode === "install" || mode === "upgrade") {
		console.error(`QingYan 处于 ${mode} 模式，评论服务尚未就绪。`);
	}
	return false;
}

probe(process.argv[2] ?? "normal")
	.then((ready) => {
		if (!ready) process.exitCode = 1;
	})
	.catch(() => {
		// 配置校验错误可能携带连接信息，探针只返回失败状态。
		process.exitCode = 1;
	});
