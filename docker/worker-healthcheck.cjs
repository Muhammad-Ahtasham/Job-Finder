// Container health check for the worker (it has no HTTP port): healthy while it keeps publishing
// its heartbeat to Redis. The key expires on its own when the worker stops.
const Redis = require('ioredis');

const redis = new Redis(process.env.REDIS_URL, {
  maxRetriesPerRequest: 1,
  connectTimeout: 3000,
  lazyConnect: true,
});
const fail = (why) => {
  console.error(`unhealthy: ${why}`);
  process.exit(1);
};
setTimeout(() => fail('timeout'), 5000).unref();
redis
  .connect()
  .then(() => redis.get('jf:worker:heartbeat'))
  .then((value) => (value ? process.exit(0) : fail('no heartbeat')))
  .catch((error) => fail(error.message));
