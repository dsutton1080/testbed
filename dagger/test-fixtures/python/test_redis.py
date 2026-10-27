import os
import redis


def test_redis_roundtrip():
    assert os.environ['REDIS_URL'] == os.environ['TB_SERVICE_REDIS_URL']
    client = redis.Redis.from_url(os.environ['REDIS_URL'])
    assert client.ping()
    client.set('testbed-fixture', 'isolated')
    assert client.get('testbed-fixture') == b'isolated'
