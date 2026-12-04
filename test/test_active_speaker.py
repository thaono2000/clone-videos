import hashlib
import tempfile
import unittest
from pathlib import Path

from scripts.run_active_speaker import sha256, sigmoid


class ActiveSpeakerHelpersTest(unittest.TestCase):
    def test_talknet_logit_is_normalized(self):
        self.assertAlmostEqual(sigmoid(0), 0.5)
        self.assertGreater(sigmoid(4), 0.8)
        self.assertLess(sigmoid(-4), 0.2)
        self.assertTrue(0 <= sigmoid(1000) <= 1)

    def test_media_hash_reads_file_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'clip.mp4'
            path.write_bytes(b'video-fixture')
            self.assertEqual(sha256(path), hashlib.sha256(b'video-fixture').hexdigest())


if __name__ == '__main__':
    unittest.main()
