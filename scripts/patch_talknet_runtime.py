#!/usr/bin/env python3
"""Apply a small, repeatable device/sidecar patch to pinned upstream TalkNet-ASD."""
import argparse
from pathlib import Path

def replace_once(path: Path, old: str, new: str, count: int = 1) -> None:
    text = path.read_text()
    actual = text.count(old)
    if actual == 0 and new in text:
        return
    if actual != count:
        raise SystemExit(f"Unexpected TalkNet source at {path}: wanted {count} occurrence(s), found {actual}")
    path.write_text(text.replace(old, new, count))

def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("runtime", type=Path)
    a = p.parse_args()
    root = a.runtime.resolve()
    talk = root / "talkNet.py"
    demo = root / "demoTalkNet.py"
    replace_once(talk, "def __init__(self, lr = 0.0001, lrDecay = 0.95, **kwargs):", "def __init__(self, lr = 0.0001, lrDecay = 0.95, device='cpu', **kwargs):")
    replace_once(talk, "import sys, time, numpy, os, subprocess, pandas, tqdm", "import sys, time, numpy, os, subprocess, tqdm")
    replace_once(talk, "        self.model = talkNetModel().cuda()", "        self.device = device\n        self.model = talkNetModel().to(self.device)")
    replace_once(talk, "self.lossAV = lossAV().cuda()", "self.lossAV = lossAV().to(self.device)")
    replace_once(talk, "self.lossA = lossA().cuda()", "self.lossA = lossA().to(self.device)")
    replace_once(talk, "self.lossV = lossV().cuda()", "self.lossV = lossV().to(self.device)")
    replace_once(talk, ".cuda()", ".to(self.device)", count=6)
    replace_once(talk, "loadedState = torch.load(path)", "loadedState = torch.load(path, map_location=self.device, weights_only=False)")
    if "parser.add_argument('--device', choices=['mps','cpu']" not in demo.read_text():
        replace_once(demo, "parser.add_argument('--pretrainModel',", "parser.add_argument('--device', choices=['mps','cpu'], default='mps', help='Torch device; MPS is preferred on Apple Silicon')\nparser.add_argument('--pretrainModel',")
    safe_detector = "class MutableContentDetector(ContentDetector):\n    def calculate_frame_score(self, frame_num, curr_hsv, last_hsv):\n        return super().calculate_frame_score(frame_num, list(curr_hsv), list(last_hsv))\n\n"
    if 'class MutableContentDetector(' not in demo.read_text():
        replace_once(demo, "from scenedetect.detectors import ContentDetector\n", "from scenedetect.detectors import ContentDetector\n\n" + safe_detector)
    replace_once(demo, "sceneManager.add_detector(ContentDetector())", "sceneManager.add_detector(MutableContentDetector())")
    replace_once(demo, "from sklearn.metrics import accuracy_score, f1_score\n", "")
    replace_once(demo, "DET = S3FD(device='cuda')", "DET = S3FD(device=args.device)")
    replace_once(demo, "s = talkNet()", "s = talkNet(device=args.device)")
    replace_once(demo, ".unsqueeze(0).cuda()", ".unsqueeze(0).to(args.device)", count=2)
    replace_once(demo, "cv2.putText(image,'%s'%(txt),", "cv2.putText(image,'T%04d %.1f'%(face['track'], txt),")
    s3fd = root / "model/faceDetector/s3fd/__init__.py"
    replace_once(s3fd, "from torchvision import transforms\n", "")
    replace_once(root / "model/faceDetector/s3fd/box_utils.py", "astype(np.int)", "astype(int)")
    print("TalkNet runtime patched for Torch MPS/CPU, anonymous track labels, and safe checkpoint loading")

if __name__ == '__main__':
    main()
