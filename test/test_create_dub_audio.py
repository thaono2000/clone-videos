import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('create_dub_audio', Path(__file__).resolve().parents[1] / 'scripts' / 'create_dub_audio.py')
dub = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dub)


class CreateDubAudioTest(unittest.TestCase):
    def test_mode_defaults_and_explicit_per_speaker_model(self):
        self.assertEqual((dub.model_config({}, 'fast')['model_key'], dub.model_config({}, 'fast')['inference_timesteps']), ('4bit', 5))
        self.assertEqual((dub.model_config({}, 'quality')['model_key'], dub.model_config({}, 'quality')['inference_timesteps']), ('8bit', 7))
        self.assertEqual((dub.model_config({}, 'adaptive')['model_key'], dub.model_config({}, 'adaptive')['inference_timesteps']), ('4bit', 7))
        self.assertEqual(dub.model_config({'model': '8bit'}, 'fast')['model_key'], '8bit')
        self.assertEqual(dub.model_config({'model': '4bit'}, 'quality')['model_key'], '4bit')

    def test_cache_key_separates_model_reference_transcript_and_inference_parameters(self):
        base = dub.cache_key('profile', 'xin chào', 'audio-a', 'câu tham chiếu', 'mlx-community/VoxCPM2-4bit', 5, 2.0)
        self.assertNotEqual(base, dub.cache_key('profile', 'xin chào', 'audio-a', 'câu tham chiếu', 'mlx-community/VoxCPM2-8bit', 5, 2.0))
        self.assertNotEqual(base, dub.cache_key('profile', 'xin chào', 'audio-b', 'câu tham chiếu', 'mlx-community/VoxCPM2-4bit', 5, 2.0))
        self.assertNotEqual(base, dub.cache_key('profile', 'xin chào', 'audio-a', 'transcript khác', 'mlx-community/VoxCPM2-4bit', 5, 2.0))
        self.assertNotEqual(base, dub.cache_key('profile', 'xin chào', 'audio-a', 'câu tham chiếu', 'mlx-community/VoxCPM2-4bit', 7, 2.0))

    def test_invalid_mode_and_parameters_fail_closed(self):
        with self.assertRaises(RuntimeError):
            dub.model_config({}, 'unknown')
        with self.assertRaises(RuntimeError):
            dub.model_config({'model': 'preset'}, 'fast')
        with self.assertRaises(RuntimeError):
            dub.model_config({'inferenceTimesteps': 0}, 'fast')

    def test_only_manually_confirmed_no_speech_is_excluded_from_voice_generation(self):
        cues = [
            {'text': 'Xin chào'},
            {'text': 'Caption maybe speech', 'groundTruthReviewed': False, 'groundTruthStatus': 'no_speech'},
            {'text': 'Sound effect caption', 'groundTruthReviewed': True, 'groundTruthStatus': 'no_speech'},
        ]
        speech, skipped = dub.filter_confirmed_non_speech(cues, 2)
        self.assertEqual([cue['text'] for cue in speech], ['Xin chào', 'Caption maybe speech'])
        self.assertEqual(skipped, 3)


if __name__ == '__main__':
    unittest.main()
