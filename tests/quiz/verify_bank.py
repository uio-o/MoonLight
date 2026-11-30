"""Offline check of the embedded bank against the cached source and local answer sheets."""
import argparse
import hashlib
import json
import tempfile
from pathlib import Path
from subprocess import check_call
import sys

parser = argparse.ArgumentParser()
parser.add_argument('--cache', required=True)
args = parser.parse_args()
root = Path(__file__).resolve().parents[2]
embedded = (root / 'apps/aether-gateway/src/channel_probe/quiz_bank.json').read_bytes()
with tempfile.TemporaryDirectory() as directory:
    rebuilt = Path(directory) / 'bank.json'
    check_call([sys.executable, str(Path(__file__).with_name('build_bank.py')), '--cache', args.cache, '--output', str(rebuilt)])
    assert rebuilt.read_bytes() == embedded
bank = json.loads(embedded)
print(bank['version'], bank['license'], hashlib.sha256(embedded).hexdigest())
previous = []
for size in (12, 23, 46):
    questions = bank['questions'][:size]
    ids = [item['id'] for item in questions]
    assert ids[:len(previous)] == previous
    previous = ids
    answers = [item['answer'] for item in questions]
    responses = [answer.lower() if index % 4 == 0 else 'ABCD'[('ABCD'.index(answer) + 1) % 4] if index % 4 == 1 else 'HTTP 429' if index % 4 == 2 else 'TIMEOUT' for index, answer in enumerate(answers)]
    valid = [(response.upper(), answer) for response, answer in zip(responses, answers) if response.upper() in list('ABCD')]
    correct = sum(actual == answer for actual, answer in valid)
    print(f'n={size} correct={correct} wrong={len(valid)-correct} rate_limited={responses.count("HTTP 429")} timeout={responses.count("TIMEOUT")} valid={len(valid)} score={100*correct/len(valid):.2f}')
    print('mapping:', ', '.join(f'{item["id"]}={item["answer"]}' for item in questions))
