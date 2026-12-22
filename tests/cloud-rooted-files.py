"""Test actual trusted file primitives on synthetic siblings, without relying on DAC or Landlock."""
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("vega_files", "docker/cloud-files.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)

class RootedFiles(unittest.TestCase):
    def test_boundaries(self):
        with tempfile.TemporaryDirectory() as raw:
            p=Path(raw)
            for n in ("workspace","home","tmp","ext","outside"):
                (p/n).mkdir()
            roots=[str(p/n) for n in ("workspace","home","tmp","ext")]
            call=lambda m,*args:worker.dispatch(roots,m,list(args))
            w=p/"workspace"; other=p/"outside"; (other/"canary").write_text("fixture")
            (w/"alias").symlink_to(other, target_is_directory=True); (w/"leaf").symlink_to(other/"canary")
            self.assertEqual((w/"leaf").read_text(),"fixture")  # Unix permissions alone allow it
            for method,args in [("readFile",[w/"leaf"]),("readRange",[w/"alias"/"canary",0,1]),
                ("writeFile",[w/"leaf","bad"]),("writeFile",[w/"alias"/"canary","bad"]),
                ("rm",[w/"alias"/"canary",{"recursive":True}]),("readdir",[w/"alias"]),
                ("mkdir",[w/"alias"/"sub",{"recursive":True}]),("cp",[w/"leaf",w/"copy",{"recursive":True}]),
                ("rename",[w/"alias"/"canary",w/"copy"]),("mkdtemp",[w/"alias"/"tmp-"])]:
                with self.subTest(method=method), self.assertRaises(OSError):
                    call(method,*[str(v) if isinstance(v,Path) else v for v in args])
            self.assertEqual((other/"canary").read_text(),"fixture"); self.assertEqual(list(other.iterdir()),[other/"canary"])
            call("mkdir",str(w/"a/b"),{"recursive":True})
            call("writeFile",str(w/"a/b/file"),"hello",{"flag":"wx"})
            self.assertEqual(call("readFile",str(w/"a/b/file"),"utf8"),"hello")
            call("cp",str(w/"a"),str(w/"copy"),{"recursive":True})
            self.assertEqual((w/"copy/b/file").read_text(),"hello")
            call("rename",str(w/"copy"),str(w/"new")); call("rm",str(w/"new"),{"recursive":True})
            self.assertFalse((w/"new").exists())
            with self.assertRaises(PermissionError): call("writeFile",str(p/"ext/file"),"no")

if __name__=="__main__": unittest.main()
