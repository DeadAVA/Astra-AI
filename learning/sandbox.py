"""Ejecuta las pruebas de un ejemplo en un sandbox de bubblewrap.

Sin red (``--unshare-all``), sin ver la carpeta de datos ni la personal: solo /usr, las
herramientas del sandbox (``ASTRA_SANDBOX_DIR``) en modo lectura y una carpeta temporal con
los archivos del ejemplo. Tiempo, procesos, tamaño de archivo y memoria limitados.
"""
import os
from pathlib import Path
import re
import resource
import shutil
import subprocess
import tempfile

from . import InputError

TIMEOUT = int(os.getenv("ASTRA_SANDBOX_TIMEOUT", "120"))
_PATH = re.compile(r"[A-Za-z0-9_][\w.-]*(?:/[A-Za-z0-9_][\w.-]*)*")


def toolchain():
    return Path(os.getenv("ASTRA_SANDBOX_DIR", "/opt/astra-learning/sandbox"))


def check_path(path):
    if not isinstance(path, str) or len(path) > 120 or not _PATH.fullmatch(path) or ".." in path.split("/"):
        raise InputError(f"Ruta de archivo no válida: {str(path)[:60]}")
    if path.split("/")[0] in ("node_modules", ".git"):
        raise InputError("No incluyas node_modules ni .git en el ejemplo.")
    return path


def _limits(memory):
    def apply():
        resource.setrlimit(resource.RLIMIT_CPU, (TIMEOUT, TIMEOUT))
        resource.setrlimit(resource.RLIMIT_FSIZE, (64 * 1024 * 1024,) * 2)
        resource.setrlimit(resource.RLIMIT_NOFILE, (1024, 1024))
        if memory:
            resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
    return apply


def _python_base(venv):
    """La venv apunta a un Python base que también debe verse dentro del sandbox.

    Devuelve (carpeta real, ruta tal como la escribe la venv): pueden diferir si hay enlaces.
    """
    cfg = venv / "pyvenv.cfg"
    for line in cfg.read_text().splitlines():
        if line.split("=", 1)[0].strip() == "home":
            home = Path(line.split("=", 1)[1].strip()).parent
            return home.resolve(), home
    raise InputError("La venv del sandbox está incompleta.")


def run_tests(runner, files, tests):
    """``files`` y ``tests`` son listas de (ruta, contenido). Devuelve un resumen o lanza InputError."""
    box = toolchain()
    if not shutil.which("bwrap"):
        raise InputError("Falta bubblewrap (bwrap) para ejecutar las pruebas en un sandbox.")
    if runner == "pytest":
        venv = box / "venv"
        if not (venv / "bin" / "python").exists():
            raise InputError("Falta el entorno de Python del sandbox. Reinstala con install-learning.sh.")
        command = ["/sandbox/venv/bin/python", "-m", "pytest", "-q", "-p", "no:cacheprovider",
                   "--color=no", "-x", "--timeout=60"] if _has_timeout(venv) else \
                  ["/sandbox/venv/bin/python", "-m", "pytest", "-q", "-p", "no:cacheprovider", "--color=no", "-x"]
        command += [path for path, _ in tests]
        memory = 2 * 1024 ** 3
    elif runner == "node":
        if not (box / "node" / "node_modules").is_dir():
            raise InputError("Faltan los paquetes de Node del sandbox. Reinstala con install-learning.sh.")
        node = shutil.which("node")
        if not node:
            raise InputError("Falta Node.js para ejecutar las pruebas.")
        command = [node, "--max-old-space-size=512", "--test", "--test-reporter=tap",
                   *[path for path, _ in tests]]
        memory = None  # V8 reserva mucho espacio virtual; se limita con --max-old-space-size.
    else:
        raise InputError("Tipo de prueba no soportado.")

    work = Path(tempfile.mkdtemp(prefix="sandbox-"))
    try:
        seen = set()
        for path, content in [*files, *tests]:
            check_path(path)
            if path in seen:
                raise InputError(f"Archivo repetido: {path}")
            seen.add(path)
            target = work / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")
        args = ["bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--clearenv",
                "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
                "--symlink", "usr/lib64", "/lib64", "--symlink", "usr/sbin", "/sbin",
                "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
                "--ro-bind", str(box), "/sandbox",
                "--bind", str(work), "/work", "--chdir", "/work",
                "--setenv", "HOME", "/tmp", "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin",
                "--setenv", "LANG", "C.UTF-8", "--setenv", "PYTHONDONTWRITEBYTECODE", "1",
                "--setenv", "PYTHONHASHSEED", "0", "--setenv", "NODE_ENV", "test", "--setenv", "CI", "1"]
        if runner == "pytest":
            real, written = _python_base(box / "venv")
            args += ["--ro-bind", str(real), str(written)]
        else:
            args += ["--ro-bind", str(box / "node" / "node_modules"), "/work/node_modules"]
        try:
            result = subprocess.run([*args, *command], capture_output=True, text=True, timeout=TIMEOUT + 15,
                                    preexec_fn=_limits(memory), stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired:
            raise InputError(f"Las pruebas superaron {TIMEOUT} s.") from None
        output = (result.stdout + "\n" + result.stderr).strip()
        output = output.replace(str(work), "/work")[-6000:]
        passed = _count(runner, output)
        if result.returncode != 0 or passed == 0:
            tail = output[-1500:] if output else f"código de salida {result.returncode}"
            raise InputError(f"Las pruebas no pasaron:\n{tail}")
        return {"runner": runner, "passed": passed, "output": output[-3000:]}
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _has_timeout(venv):
    return any((venv / "lib").glob("python*/site-packages/pytest_timeout.py"))


def _count(runner, output):
    if runner == "pytest":
        match = re.search(r"(\d+) passed", output)
        return int(match.group(1)) if match else 0
    match = re.search(r"^# pass (\d+)", output, re.M)
    return int(match.group(1)) if match else 0
