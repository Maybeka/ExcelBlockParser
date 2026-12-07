"""Test-only bounded real-WebView endurance checks; no production startup changes."""

from concurrent.futures import ThreadPoolExecutor
import json
import multiprocessing
import os
from pathlib import Path
import shutil
import time

from .native_suite import NativeUI


def host_memory_bytes():
    """Measure host only, explicitly excluding WebView subprocesses."""
    if os.name == 'nt':
        from System.Diagnostics import Process
        process = Process.GetCurrentProcess()
        try:
            process.Refresh()
            return int(process.WorkingSet64)
        finally:
            process.Dispose()
    import resource
    import sys
    maximum = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return maximum if sys.platform == 'darwin' else maximum * 1024


def assert_bounded(samples):
    """Compare like-for-like idle states after three warm-up iterations."""
    steady = samples[3:]
    if len(steady) < 3:
        raise ValueError('Soak requires at least six completed cycles')
    baseline = steady[0]
    for sample in steady:
        if sample['nodes'] > baseline['nodes'] + 100:
            raise RuntimeError(f'DOM growth after warm-up: {samples}')
        if sample['canvases'] > baseline['canvases']:
            raise RuntimeError(f'Canvas growth after warm-up: {samples}')
        if sample['cacheEntries'] > 2:
            raise RuntimeError(f'Unexpected workbook cache growth: {samples}')
        if sample['children'] > baseline['children']:
            raise RuntimeError(f'Python child-process growth: {samples}')
        if sample.get('hostMemoryBytes', 0) > baseline.get('hostMemoryBytes', 0) + (256 << 20):
            raise RuntimeError(f'Host memory growth exceeds 256 MiB: {samples}')
    durations = [sample['seconds'] for sample in steady]
    # A large allowance accommodates hidden WebView timer throttling. This is a
    # runaway-work guard, not a hardware-independent performance benchmark.
    if max(durations) > max(60, durations[0] * 5):
        raise RuntimeError(f'Soak cycle latency regressed: {durations}')


def run(window, api, directory):
    ui = NativeUI(window)
    cycles = int(os.environ.get('PYWEBVIEW_SOAK_CYCLES', '20'))
    if not 6 <= cycles <= 200:
        raise ValueError('PYWEBVIEW_SOAK_CYCLES must be between 6 and 200')
    root = Path(__file__).resolve().parents[1]
    samples = Path(directory) / 'samples'
    shutil.copytree(root / '.tmp/pywebview-browser-fixtures', samples)
    ui.wait('Boolean(window.__excelBlockParserSelectionState) && Boolean(window.pywebview?.runtimeInfo)')
    ui.read("""(() => {
      window.__soakErrors = [];
      addEventListener('error', event => window.__soakErrors.push(String(event.error || event.message)));
      addEventListener('unhandledrejection', event => window.__soakErrors.push(String(event.reason)));
    })()""")
    package = {'entryPath': 'main.py', 'files': [{'path': 'main.py', 'source':
        'from tools import value\ndef process(context): return {"cycle": value(context["cycle"])}'},
        {'path': 'tools.py', 'source': 'def value(number): return number'}]}
    infinite = {'entryPath': 'main.py', 'files': [{'path': 'main.py', 'source':
        'def process(context):\n while True: pass\n'}]}
    measurements = []
    for cycle in range(cycles):
        started = time.monotonic()
        previous_unit = ui.read('window.__excelBlockParserSelectionState?.()?.range?.unitId || null')
        api._select('OPEN', samples / 'normal.json')
        ui.button('Open Project')
        if cycle:
            ui.choose('Open another project?', 2)
        ui.wait("document.querySelectorAll('.workbook-tab').length === 2")
        ui.wait(f"window.__excelBlockParserSelectionState()?.sheetName === 'First' && Boolean(window.__excelBlockParserSelectionState()?.range?.unitId) && window.__excelBlockParserSelectionState().range.unitId !== {json.dumps(previous_unit)}")
        for workbook, sheet in [('first.xlsx', 'Second'), ('second.xlsx', 'Ungrouped'),
                                ('first.xlsx', 'First')]:
            ui.tab(workbook)
            ui.tab(sheet)
            ui.wait(f"window.__excelBlockParserSelectionState()?.sheetName === {json.dumps(sheet)} && window.__excelBlockParserSelectionState()?.a1Notation === 'A1'")
        ui.menu('Project Python')
        ui.wait("Boolean(document.querySelector('.python-project-workspace .cm-editor'))")
        ui.tab('Input')
        ui.tab('Script')
        ui.button('Back to workspace')
        ui.wait("!document.querySelector('.python-project-workspace')")
        if cycle % 4 == 0:
            with ThreadPoolExecutor(max_workers=1) as executor:
                future = executor.submit(api.RunProjectPython, infinite, '{}')
                try:
                    deadline = time.monotonic() + 15
                    while not api.CancelPythonRun():
                        if time.monotonic() > deadline:
                            raise RuntimeError('Soak cancellation never reached a running process')
                        time.sleep(0.02)
                    cancelled = future.result(timeout=20)
                    if cancelled['ok'] or 'KeyboardInterrupt' not in cancelled.get('error', ''):
                        raise RuntimeError(f'Soak cancellation failed: {cancelled}')
                finally:
                    api.CancelPythonRun()
        result = api.RunProjectPython(package, json.dumps({'cycle': cycle}))
        if not result['ok'] or json.loads(result['resultJson']) != {'cycle': cycle}:
            raise RuntimeError(f'Soak multi-file Python result mismatch: {result}')
        idle = ui.read("""({nodes: document.querySelectorAll('*').length,
          canvases: document.querySelectorAll('canvas').length,
          cacheEntries: Object.keys(window.__excelBlockParserStagedCacheState?.() || {}).length,
          errors: window.__soakErrors})""")
        if idle.pop('errors'):
            raise RuntimeError('Unhandled frontend exception during soak')
        idle.update(cycle=cycle + 1, seconds=round(time.monotonic() - started, 3),
                    children=len(multiprocessing.active_children()), hostMemoryBytes=host_memory_bytes())
        measurements.append(idle)
        print(f'SOAK {json.dumps(idle)}', flush=True)
        if len(measurements) >= 6:
            assert_bounded(measurements)
        if cycle == 3:
            ui.read("window.__soakBaselineNodes = new Set(document.querySelectorAll('*'))")
    growth = ui.read("Array.from(document.querySelectorAll('div')).filter(node => !window.__soakBaselineNodes.has(node) && !node.className && !node.children.length).map(node => ({html: node.outerHTML, parent: node.parentElement.tagName + '.' + node.parentElement.className}))")
    print(f'SOAK final new empty containers: {json.dumps(growth)}', flush=True)
    if api._selections:
        raise RuntimeError('Unconsumed native dialogs after soak')
    print(f'PASS pywebview soak: {cycles} cycles; no DOM/canvas/cache/child-count growth beyond recorded bounds', flush=True)
