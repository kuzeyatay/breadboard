import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import tracemalloc
from types import SimpleNamespace
import unittest
from unittest.mock import patch


SOURCE = Path(__file__).resolve().parents[1] / "shaper-bridge.py"


class ShaperBridgeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("shaper_bridge", SOURCE)
        cls.bridge = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.bridge)

    def test_dependency_probe_recognizes_missing_and_broken_cuda_packages(self):
        torch = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: True))
        imports = {"torch": torch, "torchsparse": SimpleNamespace(SparseTensor=object),
                   "torch_cluster": SimpleNamespace(fps=object), "torchvision": SimpleNamespace(transforms=object)}
        with patch.object(self.bridge.importlib.util, "find_spec", return_value=object()), \
                patch.object(self.bridge.importlib, "import_module", side_effect=lambda name: imports[name]):
            self.assertEqual(self.bridge.probe_environment(), {"missing": [], "cuda": True})
            imports["torch_cluster"] = SimpleNamespace()
            self.assertEqual(self.bridge.probe_environment(), {"missing": ["torch_cluster"], "cuda": True})
            torch.cuda.is_available = lambda: False
            self.assertFalse(self.bridge.probe_environment()["cuda"])
            del imports["torch"]
            self.assertEqual(self.bridge.probe_environment(), {"missing": ["torch"], "cuda": False})

    def test_stage_drains_a_long_unterminated_log_in_bounded_memory(self):
        writer = (
            "import sys\n"
            "for i in range(256): sys.stdout.buffer.write(b'x' * 16384)\n"
            "sys.stdout.buffer.write(b' final diagnostic')\n"
            "sys.exit(1)"
        )
        events = io.StringIO()
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stdout(events):
            tracemalloc.start()
            try:
                with self.assertRaises(RuntimeError) as failure:
                    self.bridge.run_stage([sys.executable, "-c", writer], Path(folder), "depth", dict(os.environ))
                peak = tracemalloc.get_traced_memory()[1]
            finally:
                tracemalloc.stop()
        message = str(failure.exception)
        self.assertTrue(message.startswith("depth failed.\n"))
        self.assertTrue(message.endswith("final diagnostic"))
        self.assertLess(len(json.dumps(message)), 16 * 1024)
        self.assertLess(peak, 1024 * 1024)
        self.assertIsNone(self.bridge.active_process)
        self.assertEqual(json.loads(events.getvalue())["event"], "stage.started")

    def test_successful_noisy_stage_completes(self):
        events = io.StringIO()
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stdout(events):
            self.bridge.run_stage([sys.executable, "-c", "print('x' * 200000)"],
                                  Path(folder), "depth", dict(os.environ))
        self.assertEqual([json.loads(s)["event"] for s in events.getvalue().splitlines()],
                         ["stage.started", "stage.completed"])
        self.assertIsNone(self.bridge.active_process)

    def test_trailing_blank_lines_keep_the_last_nonempty_diagnostics(self):
        writer = "import sys; print('before'); print('last diagnostic'); print('\\n' * 20000); sys.exit(1)"
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(RuntimeError) as failure:
                self.bridge.run_stage([sys.executable, "-c", writer], Path(folder), "depth", dict(os.environ))
        self.assertEqual(str(failure.exception), "depth failed.\nbefore\nlast diagnostic")

    @unittest.skipUnless(all(importlib.util.find_spec(m) for m in ("cv2", "numpy", "PIL")), "ShapeR image libraries required")
    def test_mask_images_survive_unicode_paths_and_small_dimensions(self):
        from PIL import Image, ImageDraw

        with tempfile.TemporaryDirectory() as folder:
            for name, size in [("ascii", (80, 60)), ("café-雪", (80, 60)), ("tiny", (2, 3)),
                               ("single", (1, 1)), ("five", (5, 5)), ("narrow", (6, 12))]:
                with self.subTest(name=name):
                    work = Path(folder) / name
                    work.mkdir()
                    source = work / "source.png"
                    image = Image.new("RGB", size, "white")
                    ImageDraw.Draw(image).rectangle((size[0] // 4, size[1] // 4,
                        size[0] * 3 // 4, size[1] * 3 // 4), fill="red")
                    image.save(source)
                    photo, fg, floor = [work / s for s in ("reference.jpg", "foreground.png", "floor.png")]
                    self.bridge.automatic_masks(source, photo, fg, floor)
                    for target, mode in [(photo, "RGB"), (fg, "L"), (floor, "L")]:
                        with Image.open(target) as saved:
                            self.assertEqual((saved.size, saved.mode), (size, mode))
                            if mode == "L":
                                self.assertLessEqual(set(saved.getdata()), {0, 255})

    @unittest.skipUnless(all(importlib.util.find_spec(m) for m in ("cv2", "numpy", "PIL")), "ShapeR image libraries required")
    def test_large_jpeg_is_reduced_before_rgb_conversion(self):
        from PIL import Image

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source = root / "large.jpg"
            with Image.new("RGB", (6400, 3600), "blue") as image:
                image.save(source)
            conversions = []
            convert = Image.Image.convert

            def measure(image, *args, **kwargs):
                conversions.append(image.size)
                return convert(image, *args, **kwargs)

            with patch.object(Image.Image, "convert", measure):
                self.bridge.automatic_masks(source, root/"photo.jpg", root/"fg.png", root/"floor.png")
            self.assertTrue(conversions)
            self.assertLess(conversions[0][0], 6400)
            with Image.open(root/"photo.jpg") as result:
                self.assertEqual(result.size, (1600, 900))


if __name__ == "__main__":
    unittest.main()
