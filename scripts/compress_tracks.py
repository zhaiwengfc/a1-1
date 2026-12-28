"""Run after model updates. The source GLB is retained for older browsers."""
import gzip
from pathlib import Path
for model in (Path(__file__).resolve().parents[1]/'game-assets'/'tracks').glob('*.glb'):
    raw = model.read_bytes()
    target = model.with_suffix('.glb.gz')
    target.write_bytes(gzip.compress(raw, compresslevel=7, mtime=0))
    assert gzip.decompress(target.read_bytes()) == raw
    print(model.name, len(raw), target.stat().st_size)
