"""Exporta ejemplos aprobados a archivos privados sin iniciar el trabajador."""
import argparse
from contextlib import closing
import json
from pathlib import Path
import sqlite3


def export(root: Path, output: Path):
    if output.resolve().is_relative_to(Path(__file__).resolve().parents[1]):
        raise ValueError("Elige un destino fuera del repositorio.")
    with closing(sqlite3.connect((root / "learning.sqlite3").resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        output.mkdir(mode=0o700, parents=True, exist_ok=False)
        for split in ("train", "eval"):
            rows = db.execute("""SELECT prompt,answer FROM examples
                WHERE split=? AND status='approved' ORDER BY rowid""", (split,))
            with (output / f"{split}.jsonl").open("x", encoding="utf-8") as stream:
                for prompt, answer in rows:
                    record = {"messages": [{"role": "user", "content": prompt},
                                           {"role": "assistant", "content": answer}]}
                    stream.write(json.dumps(record, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="Carpeta nueva para train.jsonl y eval.jsonl")
    parser.add_argument("--root", type=Path, default=Path("/var/lib/astra-learning/data"))
    args = parser.parse_args()
    export(args.root, args.output)
