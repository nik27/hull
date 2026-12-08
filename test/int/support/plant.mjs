// Answers with argv[2] on a TCP and a UDP port of every address of its network.
import dgram from "node:dgram";
import net from "node:net";

const nonce = process.argv[2];
const tcp = net.createServer((socket) => {
	socket.on("error", () => {});
	socket.end(nonce);
});
const udp = dgram.createSocket("udp4");
udp.on("message", (_, from) => udp.send(nonce, from.port, from.address));
tcp.listen(0, "0.0.0.0", () => {
	udp.bind(0, "0.0.0.0", () => {
		console.log(JSON.stringify({ tcp: tcp.address().port, udp: udp.address().port }));
	});
});
