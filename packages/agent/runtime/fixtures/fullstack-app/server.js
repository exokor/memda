const createServer = require('./server/index');
const config = require('./config/default');

const { server } = createServer(config);

server.listen(config.port, config.host, () => {
  console.log(`Server running at http://${config.host}:${config.port}/`);
});
