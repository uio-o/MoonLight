"""Rebuild the C-Eval selection from pinned validation shards (requires fastparquet)."""
import argparse
import hashlib
import json
from pathlib import Path
from urllib.request import urlopen

from fastparquet import ParquetFile

REVISION = '617524a00b307ff6f9933702f724131fe12ca7ce'
SHARDS = {
    'high_school_geography': '4bad8dbc69442c2e2c57cabfc0d87e9c9b68f1271d5826787af678a5eeeedd85',
    'chinese_language_and_literature': '50f20440e7a7893303db46c7eb0ec3612e3ea85d0cf841cfbdd5e9898f861c9c',
    'education_science': '6f3a48fc3b60c03e44b2f32b1fdb214967e5112de3ba3631c9e3df24d1e77fe6',
    'modern_chinese_history': 'e929497b84918ec9860925167ad1ed13362ccc6d0575b8267235647c829c374a',
}


def read_shard(subject, cache, origin):
    path = cache / f'{subject}.parquet'
    if not path.exists():
        url = f'{origin}/datasets/ceval/ceval-exam/resolve/{REVISION}/{subject}/val-00000-of-00001.parquet'
        with urlopen(url, timeout=60) as response:
            data = response.read()
        assert hashlib.sha256(data).hexdigest() == SHARDS[subject], subject
        path.write_bytes(data)
    assert hashlib.sha256(path.read_bytes()).hexdigest() == SHARDS[subject], subject
    rows = ParquetFile(str(path)).to_pandas().to_dict('records')
    return {row['id']: row for row in rows}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--cache', required=True, type=Path)
    parser.add_argument('--origin', default='https://huggingface.co')
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    args.cache.mkdir(parents=True, exist_ok=True)
    shards = {subject: read_shard(subject, args.cache, args.origin) for subject in SHARDS}
    mapping = json.loads(Path(__file__).with_name('selection.json').read_text('utf-8'))
    questions = []
    for subject, source_id in mapping:
        row = shards[subject][source_id]
        options = [row[key].strip() for key in 'ABCD']
        assert row['answer'] in list('ABCD') and all(options) and len(set(options)) == 4
        questions.append(dict(id=f'{subject}/val/{source_id}', question=row['question'].strip(),
                              options=options, answer=row['answer']))
    assert len(questions) == len({row['question'] for row in questions}) == 46
    bank = dict(version=f'ceval-{REVISION}-v1', source='https://huggingface.co/datasets/ceval/ceval-exam',
                license='CC-BY-NC-SA-4.0', questions=questions)
    args.output.write_bytes(json.dumps(bank, ensure_ascii=False, indent=2).encode() + bytes([10]))
    print('verified 46 unique stems, answer keys, four options and four pinned SHA-256 digests')
