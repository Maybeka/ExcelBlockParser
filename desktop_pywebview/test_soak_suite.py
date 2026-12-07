import unittest

from .soak_suite import assert_bounded


class SoakPolicyTests(unittest.TestCase):
    def samples(self):
        return [dict(nodes=1000, canvases=3, cacheEntries=2, children=1, seconds=1) for _ in range(8)]

    def test_accepts_bounded_idle_states_and_warmup(self):
        samples = self.samples()
        samples[0]['nodes'] = 5000
        assert_bounded(samples)

    def test_rejects_short_runs(self):
        with self.assertRaises(ValueError):
            assert_bounded(self.samples()[:5])

    def test_negative_controls_detect_leaks_and_slowdown(self):
        for key, value, message in [('nodes', 1200, 'DOM'), ('canvases', 4, 'Canvas'),
                                    ('cacheEntries', 3, 'cache'), ('children', 2, 'child'),
                                    ('hostMemoryBytes', 300 << 20, 'memory'),
                                    ('seconds', 100, 'latency')]:
            with self.subTest(key=key):
                samples = self.samples()
                samples[-1][key] = value
                with self.assertRaisesRegex(RuntimeError, message):
                    assert_bounded(samples)
