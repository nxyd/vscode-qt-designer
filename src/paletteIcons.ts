// Project-owned artwork. Keep it in logical coordinates so it scales cleanly with the webview.
const paths: Record<string, string> = {
    QHBoxLayout: 'M2 3h12v10H2zM6 3v10M10 3v10',
    QVBoxLayout: 'M2 3h12v10H2zM2 6.5h12M2 9.5h12',
    QGridLayout: 'M2 3h12v10H2zM8 3v10M2 8h12',
    QFormLayout: 'M2 4h3m-3 8h3m2-10h7v4H7zm0 8h7v4H7z',
    HorizontalSpacer: 'M2 4v8m12-8v8M2 8h2l1.5-2.5 2.5 5 2.5-5L12 8h2',
    QPushButton: 'M4 4h8a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM5.5 8h5',
    QToolButton: 'M3 3h10v10H3zM5.5 8h.01M8 8h.01M10.5 8h.01',
    QRadioButton: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 1 0 0-11zM8 6a2 2 0 1 0 0 4 2 2 0 1 0 0-4z',
    QCheckBox: 'M2.5 2.5h11v11h-11zM5 8l2 2 4-4',
    QCommandLinkButton: 'M3 11l8-7m-5 0h5v5m-8 4h10',
    QDialogButtonBox: 'M1.5 4h13v8h-13zM4 8h2m4 0h2',
    QListView: 'M3 4h.01M6 4h7M3 8h.01M6 8h7M3 12h.01M6 12h7',
    QTreeView: 'M3 3v9h4M3 7h4m2 0h4m-4 5h4',
    QTableView: 'M2 3h12v10H2zM2 6h12M2 9.5h12M6 6v7m4-7v7',
    QColumnView: 'M2 3h12v10H2zM6 3v10M10 3v10M3.5 6h1m3 2h1m3 2h1',
    QUndoView: 'M6 3 3 6l3 3M3 6h6.5a3.5 3.5 0 0 1 0 7H6',
    QListWidget: 'M2 2.5h12v11H2zM4.5 5.5h7m-7 2.5h7m-7 2.5h4',
    QTreeWidget: 'M2 2.5h12v11H2zM5 5v6h2m-2-3h2m2 0h2m-2 3h2',
    QTableWidget: 'M2 3h12v10H2zM2 6h12M2 9.5h12M6 3v10m4-7v7M7.5 8h1',
    QGroupBox: 'M7 3h6v10H3V6m0-3h2m0 4h6m-6 3h4',
    QScrollArea: 'M2 2.5h12v11H2zM10.5 3v10M12.25 5.5v3M4.5 5h4m-4 3h4',
    QToolBox: 'M2.5 2.5h11v11h-11zM3 5.5h10M3 10.5h10M5 8h6',
    QTabWidget: 'M2 13V3h5l1.5 2H14v8zM2 6h12',
    QStackedWidget: 'M2.5 2.5h9v8h-9zM5 12.5h8.5V5',
    QFrame: 'M2 2.5h12v11H2zM4 4.5h8v7H4z',
    QWidget: 'M2 3h12v10H2zM4.5 5.5h.01',
    QMdiArea: 'M2 2h12v12H2zM4.5 4.5h5v4h-5zm3 5.5h4v2h-4z',
    QDockWidget: 'M2 3h12v10H2zM2 6h12M10 6v7m1-8.5h1',
    QComboBox: 'M2 4h12v8H2zM4 8h3m2.5-1 1.5 1.5L12.5 7',
    QFontComboBox: 'M2 4h12v8H2zM4 10l1.5-4L7 10M4.5 9h2m3-2 1.5 1.5L12.5 7',
    QLineEdit: 'M2 4h12v8H2zM5 6v4m-1.5-4h3m-3 4h3m2-2h3',
    QTextEdit: 'M2 2h12v12H2zM4.5 5h7m-7 3h7m-7 3h4',
    QPlainTextEdit: 'M3 2h7l3 3v9H3zm7 0v3h3M5 7h6m-6 2h6m-6 2h4',
    QSpinBox: 'M2 4h12v8H2zM9 4v8M5 7l1-1v4m4.5-3L12 5.5 13.5 7m-3 2 1.5 1.5L13.5 9',
    QDoubleSpinBox: 'M2 4h12v8H2zM9 4v8m-5-2h.01M6 7l1-1v4m3.5-3L12 5.5 13.5 7m-3 2 1.5 1.5L13.5 9',
    QTimeEdit: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 1 0 0-11zM8 5v3l2 1',
    QDateEdit: 'M2 4h12v9H2zM2 7h12M5 2.5v3m6-3v3M5 10h.01m3 0h.01m3 0h.01',
    QDateTimeEdit: 'M2 4h12v9H2zM2 7h12M5 2.5v3m6-3v3M6 9h.01m3 0v2l2 1',
    QDial: 'M4 12a5.5 5.5 0 1 1 8 0M8 8l2-2m-4 7h4',
    QScrollBar: 'M1.5 5h13v6h-13zM4.25 7 3 8l1.25 1m7.5-2L13 8l-1.25 1M6 6.5h4v3H6z',
    QSlider: 'M2 8h5m4 0h3M7 5.5h4v5H7z',
    QKeySequenceEdit: 'M2 4h12v8H2zM4.5 6.5h.01m2.5 0h.01m2.5 0h.01m2.5 0h.01M4.5 9.5h7',
    QLabel: 'M2 12l3.5-8L9 12m-6-2.5h5m3-2h3m-3 3h2',
    QTextBrowser: 'M2 3h12v10H2zM2 6h12M4 8.5h7m-7 2h4m-4-6h.01m2 0h.01',
    QGraphicsView: 'M2 2.5h12v11H2zM4 10l2.5-3 2 2 1-1 2.5 3M10.5 5.5h.01',
    QCalendarWidget: 'M2 3.5h12v10H2zM2 6.5h12M5 2v3m6-3v3M5 9h.01m3 0h.01m3 0h.01M5 11.5h.01m3 0h.01m3 0h.01',
    QLCDNumber: 'M2 3.5h12v9H2zM5.2 6h1.6v4H5.2zm4.2 0h1.6l.5.5v1.2l-.5.3 0 .3.5.3v1l-.5.4H9.4',
    QProgressBar: 'M1.5 5h13v6h-13zM4 7v2m2-2v2m2-2v2',
    Line: 'M2 8h12',
    QOpenGLWidget: 'm8 2 5 3v6l-5 3-5-3V5zm0 6 5-3M8 8 3 5m5 3v6',
};

const rotatable = new Set(['Line', 'QScrollBar', 'QSlider']);

export function paletteIcon(cls: string, vertical: boolean): string {
    const spacer = cls === 'VerticalSpacer';
    const path = paths[spacer ? 'HorizontalSpacer' : cls] ?? paths.QWidget;
    const rotation = spacer || (vertical && rotatable.has(cls)) ? ' transform="rotate(90 8 8)"' : '';
    return '<svg class="pal-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor"'
        + ' stroke-width="1.15" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">'
        + `<path d="${path}"${rotation}/></svg>`;
}
