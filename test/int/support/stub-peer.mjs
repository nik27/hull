// Stands in for the proxy: answers any HTTP request with 200 on argv[2]:argv[3], and only there.
import net from "node:net";

const [host, port] = process.argv.slice(2);
net
	.createServer((socket) => {
		socket.on("error", () => {});
		socket.once("data", () => {
			socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
		});
	})
	.listen(Number(port), host, () => console.log("up"));
