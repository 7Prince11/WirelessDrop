"""PySide6 receiver window. The aiohttp loop runs off the UI thread."""

import asyncio
import os
import socket
from pathlib import Path
from threading import Event

from aiohttp import web
from PySide6.QtCore import QRectF, Qt, QThread, QStandardPaths, QUrl, Signal
from PySide6.QtGui import QColor, QDesktopServices, QPainter, QPen, QRadialGradient
from PySide6.QtWidgets import (
    QApplication, QComboBox, QFrame, QHBoxLayout, QLabel, QMainWindow,
    QProgressBar, QPushButton, QSizePolicy, QVBoxLayout, QWidget,
)

from discovery import Advertiser, local_ipv4_addresses
from server import ACTIVE, PORT, Receiver

INK = "#0d1422"
MINT = "#a9f5d0"


class NetworkWorker(QThread):
    snapshot = Signal(object)
    network = Signal(object, str)
    failure = Signal(str)

    def __init__(self, folder):
        super().__init__()
        self.receiver = Receiver(folder)
        self.loop = None
        self.stopping = Event()

    def run(self):
        try:
            asyncio.run(self.serve())
        except OSError:
            self.failure.emit(f"Couldn’t listen on port {PORT}. Close any other WirelessDrop instance and reopen the app.")

    async def serve(self):
        self.loop = asyncio.get_running_loop()
        runner = web.AppRunner(self.receiver.create_app(), shutdown_timeout=2, handler_cancellation=True)
        await runner.setup()
        advertiser = asyncio.create_task(self.advertise())
        try:
            await web.TCPSite(runner, "0.0.0.0", PORT).start()
            previous = None
            while not self.stopping.is_set():
                transfer = self.receiver.current()
                current = transfer.snapshot() if transfer else None
                if current != previous:
                    self.snapshot.emit(current)
                    previous = current
                await asyncio.sleep(0.12)
        finally:
            advertiser.cancel()
            await asyncio.gather(advertiser, return_exceptions=True)
            await runner.cleanup()
            self.loop = None

    async def advertise(self):
        advertiser = Advertiser()
        previous = None
        try:
            while True:
                addresses = local_ipv4_addresses()
                if addresses != previous:
                    await advertiser.close()
                    if addresses:
                        self.network.emit(addresses, "Starting discovery")
                        try:
                            await advertiser.start(self.receiver.device_name, PORT, addresses)
                            self.network.emit(addresses, "Discoverable")
                        except (OSError, RuntimeError):
                            self.network.emit(addresses, "Manual connection")
                            await asyncio.sleep(3)
                            continue
                    else:
                        self.network.emit(addresses, "Waiting for network")
                    previous = addresses
                await asyncio.sleep(3)
        finally:
            await advertiser.close()

    def decide(self, transfer_id, accepted):
        if self.loop:
            self.loop.call_soon_threadsafe(self.receiver.decide, transfer_id, accepted)


class Radar(QWidget):
    def __init__(self):
        super().__init__()
        self.setMinimumSize(230, 220)
        self.setSizePolicy(QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Expanding)

    def paintEvent(self, event):
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing)
        center = self.rect().center()
        x, y = center.x(), center.y()
        radius = min(x, y, 154) - 12
        glow = QRadialGradient(x, y, radius)
        glow.setColorAt(0, QColor("#253a6a"))
        glow.setColorAt(1, QColor("#151f34"))
        painter.setPen(Qt.PenStyle.NoPen)
        painter.setBrush(glow)
        painter.drawEllipse(QRectF(x - radius, y - radius, radius * 2, radius * 2))
        painter.setBrush(Qt.BrushStyle.NoBrush)
        painter.setPen(QPen(QColor("#364866"), 1))
        painter.drawLine(x - radius, y, x + radius, y)
        painter.drawLine(x, y - radius, x, y + radius)
        for scale in (1, 0.76, 0.51):
            ring = radius * scale
            painter.drawEllipse(QRectF(x - ring, y - ring, ring * 2, ring * 2))
        for dx, dy, color in ((0, -radius, "#798cf9"), (radius, 0, MINT), (-radius, 0, "#798cf9")):
            painter.setPen(Qt.PenStyle.NoPen)
            painter.setBrush(QColor(color))
            painter.drawEllipse(QRectF(x + dx - 3.5, y + dy - 3.5, 7, 7))
        painter.setBrush(QColor("#1b2943"))
        painter.setPen(QPen(QColor("#536a90"), 1.5))
        painter.drawRoundedRect(QRectF(x - 40, y - 40, 80, 80), 23, 23)
        painter.setBrush(Qt.BrushStyle.NoBrush)
        painter.setPen(QPen(QColor(MINT), 2.5, Qt.PenStyle.SolidLine, Qt.PenCapStyle.RoundCap))
        painter.drawRoundedRect(QRectF(x - 20, y - 14, 40, 25), 4, 4)
        painter.drawLine(x - 26, y + 17, x + 26, y + 17)


def label(text, role="body", wrap=False):
    widget = QLabel(text)
    widget.setObjectName(role)
    widget.setTextFormat(Qt.TextFormat.PlainText)
    widget.setWordWrap(wrap)
    return widget


def display_size(size):
    if size is None:
        return "Unknown size"
    for scale, unit in ((1024**3, "GB"), (1024**2, "MB"), (1024, "KB")):
        if size >= scale:
            tenths = (size * 10 + scale // 2) // scale
            return f"{tenths // 10}.{tenths % 10} {unit}"
    return f"{size} B"


class Window(QMainWindow):
    def __init__(self):
        super().__init__()
        self.setWindowTitle("WirelessDrop")
        self.resize(960, 620)
        self.setMinimumSize(720, 520)
        downloads = QStandardPaths.writableLocation(QStandardPaths.StandardLocation.DownloadLocation)
        self.folder = Path(downloads) / "WirelessDrop"
        self.transfer = None

        root = QWidget()
        root.setObjectName("root")
        self.setCentralWidget(root)
        layout = QVBoxLayout(root)
        layout.setContentsMargins(34, 26, 34, 23)
        layout.setSpacing(20)

        header = QHBoxLayout()
        header.addWidget(label("WirelessDrop", "brand"))
        header.addStretch()
        self.status = label("Starting receiver", "badge")
        header.addWidget(self.status)
        layout.addLayout(header)

        columns = QHBoxLayout()
        columns.setSpacing(16)
        layout.addLayout(columns, 1)

        identity = QFrame(objectName="identity")
        identity_layout = QVBoxLayout(identity)
        identity_layout.setContentsMargins(23, 19, 23, 24)
        identity_layout.setSpacing(6)
        identity_layout.addWidget(label("THIS PC", "eyebrow"))
        identity_layout.addWidget(Radar(), 1)
        device = label(socket.gethostname(), "device", True)
        device.setAlignment(Qt.AlignmentFlag.AlignCenter)
        identity_layout.addWidget(device)
        connection = label("Local Wi-Fi receiver", "muted")
        connection.setAlignment(Qt.AlignmentFlag.AlignCenter)
        identity_layout.addWidget(connection)
        columns.addWidget(identity, 5)

        card = QFrame(objectName="card")
        card_layout = QVBoxLayout(card)
        card_layout.setContentsMargins(26, 24, 26, 24)
        card_layout.setSpacing(11)
        card_layout.addWidget(label("PHONE TO PC", "eyebrow"))
        card_layout.addStretch()
        self.title = label("Ready to receive", "headline", True)
        card_layout.addWidget(self.title)
        self.detail = label(
            "Open WirelessDrop on your Android phone and choose this PC to send a file.",
            "body", True,
        )
        card_layout.addWidget(self.detail)
        self.file = label("", "file")
        self.file.setSizePolicy(QSizePolicy.Policy.Ignored, QSizePolicy.Policy.Preferred)
        self.file.hide()
        card_layout.addWidget(self.file)
        self.progress = QProgressBar()
        self.progress.setTextVisible(False)
        self.progress.hide()
        card_layout.addWidget(self.progress)

        actions = QHBoxLayout()
        self.decline = QPushButton("Decline")
        self.decline.clicked.connect(lambda: self.decide(False))
        self.accept = QPushButton("Accept file", objectName="primary")
        self.accept.clicked.connect(lambda: self.decide(True))
        self.decline.hide()
        self.accept.hide()
        actions.addWidget(self.decline, 1)
        actions.addWidget(self.accept, 1)
        card_layout.addLayout(actions)
        card_layout.addStretch()
        columns.addWidget(card, 6)

        footer = QHBoxLayout()
        footer.addWidget(label("PC address", "muted"))
        self.addresses = QComboBox()
        self.addresses.addItem("Waiting for network")
        self.addresses.setEnabled(False)
        footer.addWidget(self.addresses)
        footer.addStretch()
        folder = QPushButton("Open receive folder")
        folder.setToolTip(str(self.folder))
        folder.clicked.connect(self.open_folder)
        footer.addWidget(folder)
        layout.addLayout(footer)

        self.worker = NetworkWorker(self.folder)
        self.worker.snapshot.connect(self.show_transfer)
        self.worker.network.connect(self.show_network)
        self.worker.failure.connect(self.show_failure)
        self.worker.start()

    def show_network(self, addresses, status):
        self.status.setText(status)
        items = [f"{address}:{PORT}" for address in addresses] or ["Waiting for network"]
        if [self.addresses.itemText(i) for i in range(self.addresses.count())] != items:
            self.addresses.clear()
            self.addresses.addItems(items)
        self.addresses.setEnabled(bool(addresses))

    def show_failure(self, message):
        self.status.setText("Receiver unavailable")
        self.title.setText("Couldn’t start receiver")
        self.detail.setText(message)

    def decide(self, accepted):
        if self.transfer:
            self.accept.setEnabled(False)
            self.decline.setEnabled(False)
            self.worker.decide(self.transfer["id"], accepted)

    def show_transfer(self, transfer):
        self.transfer = transfer
        status = transfer["status"]
        name = transfer["savedName"] or transfer["name"]
        sender = transfer["sender"] or "Android phone"
        size = transfer["size"]
        title, detail = {
            "pending": ("Incoming file", f"{sender} wants to send a file to this PC."),
            "accepted": ("Waiting for file", "Request accepted. The phone is starting the upload."),
            "receiving": ("Receiving file", f"{display_size(transfer['received'])} received"),
            "complete": ("File received", "Saved in your WirelessDrop receive folder."),
            "declined": ("Request declined", "Ready for another file."),
            "expired": ("Request timed out", "Send a new request from your phone."),
            "cancelled": ("Request cancelled", "Ready for another file."),
            "failed": ("Transfer interrupted", transfer["message"] or "Ask the sender to try again."),
        }[status]
        self.title.setText(title)
        self.detail.setText(detail)
        line = f"{name}  ·  {display_size(size)}"
        self.file.setText(self.file.fontMetrics().elidedText(
            line, Qt.TextElideMode.ElideMiddle, max(220, self.file.width() - 28)
        ))
        self.file.setToolTip(line)
        self.file.show()
        self.accept.setVisible(status == "pending")
        self.decline.setVisible(status == "pending")
        self.accept.setEnabled(status == "pending")
        self.decline.setEnabled(status == "pending")
        self.progress.setVisible(status in ACTIVE and status != "pending")
        if status == "receiving" and size:
            self.progress.setRange(0, 100)
            self.progress.setValue(min(100, transfer["received"] * 100 // size))
        else:
            self.progress.setRange(0, 0)

    def open_folder(self):
        try:
            self.folder.mkdir(parents=True, exist_ok=True)
            QDesktopServices.openUrl(QUrl.fromLocalFile(str(self.folder)))
        except OSError:
            self.detail.setText("Couldn’t open the receive folder. Check permissions for Downloads.")

    def closeEvent(self, event):
        self.worker.stopping.set()
        self.worker.wait()
        super().closeEvent(event)


STYLES = f"""
QWidget#root {{ background: {INK}; }}
QLabel {{ color: #edf1ff; font-family: 'Segoe UI'; }}
QLabel#brand {{ font-size: 25px; font-weight: 700; }}
QLabel#badge {{ color: {MINT}; background: #18352e; border: 1px solid #2a5046;
  border-radius: 13px; padding: 6px 12px; font-size: 12px; font-weight: 600; }}
QFrame#identity, QFrame#card {{ border: 1px solid #2b3850; border-radius: 22px; }}
QFrame#identity {{ background: #151f34; }}
QFrame#card {{ background: #141d2e; }}
QLabel#eyebrow {{ color: #a7b5fc; font-size: 11px; font-weight: 700; }}
QLabel#device {{ font-size: 21px; font-weight: 650; }}
QLabel#headline {{ font-size: 30px; font-weight: 700; }}
QLabel#body {{ color: #b7c3da; font-size: 14px; }}
QLabel#muted {{ color: #a6b3cc; font-size: 12px; }}
QLabel#file {{ background: #202d45; border: 1px solid #344461; border-radius: 10px;
  padding: 12px; font-size: 13px; }}
QPushButton, QComboBox {{ color: #edf1ff; background: #1d2940; border: 1px solid #3a4a68;
  border-radius: 9px; padding: 8px 12px; font: 600 13px 'Segoe UI'; }}
QComboBox {{ padding-right: 22px; }}
QComboBox QAbstractItemView {{ background: #1d2940; color: #edf1ff; selection-background-color: #3d4e75; }}
QPushButton:hover, QComboBox:hover {{ background: #2b3b59; }}
QPushButton:focus, QComboBox:focus {{ border-color: #a7b5fc; }}
QPushButton#primary {{ background: {MINT}; color: #10251c; border-color: {MINT}; }}
QPushButton#primary:hover {{ background: #caffea; }}
QPushButton:disabled, QPushButton#primary:disabled, QComboBox:disabled {{
  background: #243149; color: #a6b3cc; border-color: #344461; }}
QProgressBar {{ background: #26334d; border: none; border-radius: 4px; min-height: 8px; max-height: 8px; }}
QProgressBar::chunk {{ background: {MINT}; border-radius: 4px; }}
"""


def main():
    app = QApplication([])
    app.setStyle("Fusion")
    app.setStyleSheet(STYLES)
    window = Window()
    window.show()
    return app.exec()


if __name__ == "__main__":
    raise SystemExit(main())
