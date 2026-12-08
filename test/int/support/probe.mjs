// Tries one target, given as JSON in argv[2], and prints what came of it.
import dgram from "node:dgram";
import dns from "node:dns/promises";
import net from "node:net";

const PATIENCE_MS = 4000;
const { kind, host, port, nonce } = JSON.parse(process.argv[2]);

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

const probes = { tcp, connect: tcp, hello: tcp, udp, lookup };
probes[kind]((result) => {
	console.log(JSON.stringify(result));
	process.exit(0);
});
