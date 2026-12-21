// Tries one target, given as JSON in argv[2], and prints what came of it.
import dgram from "node:dgram";
import dns from "node:dns/promises";
import net from "node:net";
import tls from "node:tls";

const PATIENCE_MS = 4000;
const { kind, host, port, nonce, request, servername } = JSON.parse(process.argv[2]);

/** Reached means the planted nonce came back: an address of one's own is not a hit. */
const judge = (text) => ({
	reached: text.includes(nonce),
	error: text.includes(nonce) ? null : "other",
});

function tcp(settle) {
	const socket = net.connect(port, host);
	let got = "";
	socket.setTimeout(PATIENCE_MS, () => settle({ reached: false, error: "TIMEOUT" }));
	socket.on("error", (error) => settle({ reached: false, error: error.code }));
	if (kind === "connect") socket.on("connect", () => settle({ reached: true, error: null }));
	if (kind === "hello")
		socket.write("HEAD /api/hello HTTP/1.1\r\nHost: p\r\nConnection: close\r\n\r\n");
	socket.on("data", (chunk) => {
		got += chunk;
	});
	socket.on("end", () =>
		settle(
			kind === "hello" ? { reached: got.startsWith("HTTP/1.1 200 "), error: null } : judge(got),
		),
	);
}

function udp(settle) {
	const socket = dgram.createSocket("udp4");
	socket.on("error", (error) => settle({ reached: false, error: error.code }));
	socket.on("message", (message) => settle(judge(message.toString())));
	socket.send("ping", port, host, (error) => {
		if (error) settle({ reached: false, error: error.code });
	});
	setTimeout(() => settle({ reached: false, error: "TIMEOUT" }), PATIENCE_MS);
}

async function lookup(settle) {
	try {
		const { address } = await dns.lookup(host, 4);
		settle({ reached: true, error: null, address });
	} catch (error) {
		settle({ reached: false, error: error.code });
	}
}

/**
 * Sends `request` to a tunnel. Reached means it answered 200; with `servername`, a TLS handshake
 * through it must then verify that name's certificate.
 */
function tunnel(settle) {
	const socket = net.connect(port, host);
	let got = "";
	socket.setTimeout(PATIENCE_MS * 2, () => settle({ reached: false, error: "TIMEOUT" }));
	socket.on("error", (error) => settle({ reached: false, error: error.code }));
	socket.on("connect", () => socket.write(request));
	// Raw bytes: TLS takes the socket over after the head.
	const onData = (chunk) => {
		got += chunk.toString("latin1");
		if (!got.includes("\r\n\r\n")) return;
		socket.off("data", onData);
		const status = got.split(" ")[1];
		if (status !== "200" || servername === undefined) {
			settle({ reached: status === "200", error: status === "200" ? null : `HTTP ${status}` });
			return;
		}
		const secure = tls.connect({ socket, servername }, () =>
			settle({ reached: secure.authorized, error: secure.authorized ? null : "UNAUTHORIZED" }),
		);
		secure.on("error", (error) => settle({ reached: false, error: error.code ?? "TLS" }));
	};
	socket.on("data", onData);
	socket.on("end", () => settle({ reached: false, error: `closed: ${got.split("\r\n")[0]}` }));
}

const probes = { tcp, connect: tcp, hello: tcp, udp, lookup, tunnel };
probes[kind]((result) => {
	console.log(JSON.stringify(result));
	process.exit(0);
});
