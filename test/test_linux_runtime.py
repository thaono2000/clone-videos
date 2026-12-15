import os
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import asr_runtime as asr
import create_dub_audio as dub
import linux_voice
import speaker_pipeline


@patch('sys.platform', 'linux')
@patch.dict(os.environ, {}, clear=True)
class LinuxRuntimeTests(unittest.TestCase):
    def test_whisper_model_and_word_timing(self):
        self.assertEqual(asr.model_id('mlx-community/whisper-large-v3-mlx'), 'Systran/faster-whisper-large-v3')
        word = SimpleNamespace(start=32.2, end=32.6, word='hai', probability=0.95)
        segment = SimpleNamespace(start=32.2, end=32.6, text='hai', words=[word])
        with patch.object(asr, 'load') as load:
            os.environ['STUDIO_DEVICE'] = 'cpu'
            model = load.return_value
            model.transcribe.return_value = (iter([segment]), SimpleNamespace(language='vi'))
            result = asr.transcribe('voice.wav', path_or_hf_repo='mlx-community/whisper-small-mlx',
                                    clip_timestamps=[32, 37], word_timestamps=True)
            load.assert_called_once_with('Systran/faster-whisper-small', 'cpu')
            self.assertEqual(result['segments'][0]['words'][0], vars(word))
            self.assertEqual(result['text'], 'hai')
            self.assertEqual(model.transcribe.call_args.kwargs['clip_timestamps'], [32, 37])

    def test_cpu_fallback_and_explicit_cuda(self):
        torch = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False))
        ct = SimpleNamespace(get_cuda_device_count=lambda: 0)
        with patch.dict(sys.modules, {'torch': torch, 'ctranslate2': ct}):
            self.assertEqual((asr.device(), speaker_pipeline.speaker_device()), ('cpu', 'cpu'))
            os.environ['STUDIO_DEVICE'] = 'cuda'
            for probe in (asr.device, speaker_pipeline.speaker_device):
                with self.assertRaisesRegex(RuntimeError, 'CUDA'):
                    probe()
            torch.cuda.is_available = lambda: True
            self.assertEqual(speaker_pipeline.speaker_device(), 'cuda')
            os.environ['STUDIO_SPEAKER_DEVICE'] = 'cpu'
            self.assertEqual(speaker_pipeline.speaker_device(), 'cpu')

    def test_retry_failed_cuda_decoding_only_in_auto(self):
        with patch.object(asr, 'device', return_value='cuda'), patch.object(asr, 'decode') as decode:
            decode.side_effect = [RuntimeError('CUDA out of memory'), {'text': 'OK'}]
            result = asr.transcribe('audio', path_or_hf_repo='small')
            self.assertEqual(result['text'], 'OK')
            self.assertEqual([c.args[1] for c in decode.call_args_list], ['cuda', 'cpu'])
            os.environ['STUDIO_ASR_DEVICE'] = 'cuda'
            decode.side_effect = RuntimeError('CUDA out of memory')
            with self.assertRaisesRegex(RuntimeError, 'CUDA'):
                asr.transcribe('audio', path_or_hf_repo='small')

    def test_linux_model_modes_and_cache_separation(self):
        for mode, steps in [('fast', 5), ('quality', 7), ('adaptive', 7)]:
            config = dub.model_config({}, mode)
            self.assertEqual(config['inference_timesteps'], steps)
            self.assertEqual(config['model'], dub.GGUF_MODEL)
            self.assertNotEqual(dub.cache_key('a', 'test', model=config['model']),
                                dub.cache_key('a', 'test', model=dub.MODEL_IDS['8bit']))
        with self.assertRaisesRegex(RuntimeError, 'Auto'):
            dub.model_config({'model': '4bit'})
        store = dub.ModelStore()
        loader = Mock()
        store.acquire(dub.GGUF_MODEL, loader)
        self.assertTrue(store.acquire(dub.GGUF_MODEL, loader)[1])
        store.clear()
        loader.return_value.close.assert_called_once()

    @patch.object(Path, 'is_file', return_value=True)
    @patch('linux_voice.subprocess.check_output', return_value='cpu\n')
    def test_cpu_build_does_not_claim_cuda(self, check, exists):
        self.assertEqual(linux_voice.backend(), 'cpu')
        os.environ['STUDIO_DEVICE'] = 'cuda'
        with self.assertRaisesRegex(RuntimeError, 'CUDA'):
            linux_voice.backend()
        os.environ['STUDIO_TTS_DEVICE'] = 'cpu'
        self.assertEqual(linux_voice.backend(), 'cpu')
