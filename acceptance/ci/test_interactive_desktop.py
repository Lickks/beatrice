import contextlib
import io
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

import interactive_desktop


class InteractiveDesktopTest(unittest.TestCase):
    def test_finish_and_idle_expiration_revoke_old_socket(self):
        for finish, expected in ((True, 0), (False, 75)):
            with self.subTest(finish=finish), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "cdp"
                ready = threading.Event()
                result = []
                with (patch.object(interactive_desktop, "IDLE_SECONDS", 0.5),
                      patch.object(interactive_desktop, "execute", return_value={"code": 0}) as execute,
                      patch.object(interactive_desktop, "print", create=True, side_effect=lambda *a, **kw: ready.set()),
                      contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO())):
                    worker = threading.Thread(target=lambda: result.append(interactive_desktop.serve(path, "id")))
                    worker.start()
                    try:
                        self.assertTrue(ready.wait(2))
                        self.assertEqual(interactive_desktop.request(path, b"console.log('hello')"), 0)
                        self.assertEqual(execute.call_args.args[:2], ("id", b"console.log('hello')"))
                        if finish:
                            self.assertEqual(interactive_desktop.request(path, b"finish\n"), 0)
                    finally:
                        worker.join(2)
                    self.assertFalse(worker.is_alive())
                    self.assertEqual(result, [expected])
                    self.assertEqual(interactive_desktop.request(path, b"console.log('stale')"), 75)
                    execute.assert_called_once()
