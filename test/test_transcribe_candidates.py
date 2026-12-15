import json
import runpy
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

class CandidateTranscriptIdentityTest(unittest.TestCase):
    @patch("sys.platform", "darwin")
    def test_repeated_candidate_ids_keep_their_speaker_scoped_keys(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            audio_a = root / 'speaker-a.wav'
            audio_b = root / 'speaker-b.wav'
            audio_a.write_bytes(b'audio-a')
            audio_b.write_bytes(b'audio-b')
            manifest = root / 'manifest.json'
            output = root / 'output.json'
            manifest.write_text(json.dumps({'items': [
                {'candidate_id': 'c00', 'candidate_key': 'SPEAKER_00:c00', 'path': str(audio_a)},
                {'candidate_id': 'c00', 'candidate_key': 'SPEAKER_02:c00', 'path': str(audio_b)},
            ]}), encoding='utf-8')

            fake_whisper = types.SimpleNamespace(
                transcribe=lambda path, **_: {
                    'language': 'zh',
                    'segments': [{'start': 0, 'end': 1, 'text': Path(path).stem}],
                }
            )
            with patch.dict(sys.modules, {'mlx_whisper': fake_whisper}), patch.object(
                sys, 'argv', ['transcribe_candidates.py', str(manifest), str(output), '--language', 'zh']
            ):
                runpy.run_path(str(Path(__file__).parents[1] / 'scripts' / 'transcribe_candidates.py'), run_name='__main__')

            results = json.loads(output.read_text(encoding='utf-8'))['results']
            self.assertEqual([item['candidate_id'] for item in results], ['c00', 'c00'])
            self.assertEqual([item['candidate_key'] for item in results], ['SPEAKER_00:c00', 'SPEAKER_02:c00'])
            self.assertEqual([item['transcript'] for item in results], ['speaker-a', 'speaker-b'])


if __name__ == '__main__':
    unittest.main()
