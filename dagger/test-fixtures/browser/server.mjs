import http from 'node:http';
http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end('<h1>Testbed Dagger browser fixture</h1>');
}).listen(Number(process.argv[2]), '0.0.0.0');
