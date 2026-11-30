import os
from pathlib import Path
from subprocess import PIPE
import time

import psutil


binary = Path('target/debug/pelican-benchmark.exe').resolve()
for sample in ('typical', 'large'):
    process = psutil.Popen([str(binary), 'measure_local_samples', '--nocapture'],
                           env=dict(os.environ, PELICAN_SAMPLE=sample), stdout=PIPE)
    peak = 0
    while process.poll() is None:
        try:
            peak = max(peak, process.memory_info().peak_wset)
        except psutil.NoSuchProcess:
            break
        time.sleep(0.001)
    output = process.stdout.read().decode()
    assert process.wait() == 0, output
    print(sample, 'peak_working_set_bytes=' + str(peak), next(row for row in output.splitlines() if row.startswith('bytes=')))
