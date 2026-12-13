# Kodi Music PWA

Ein mobiler Streaming-Client für die Musikbibliothek eines Kodi-Servers. Die App steuert Kodi nicht fern: Kodi liefert Bibliotheksdaten und Dateien, die Wiedergabe erfolgt lokal im HTML5-Audioplayer des Smartphones.

## Installation im Kodi-Webserver

1. In Kodi unter **Einstellungen → Dienste → Steuerung** den Webserver aktivieren, Port `8080` (oder den gewünschten Port) festlegen und Benutzername/Passwort konfigurieren.
2. Diese Dateien gemeinsam in das Verzeichnis des Kodi-Webservers kopieren: `index.html`, `style.css`, `app.js`, `manifest.json`, `icon.svg`, `icon.png` und `sw.js`.
3. Im Smartphone-Browser `http://<Kodi-IP>:8080/` öffnen und in der App dieselbe Server-IP, den Port sowie Kodi-Zugangsdaten eintragen.
4. Die erste Bibliotheksabfrage kann bei großen Sammlungen etwas dauern. In den Einstellungen aktualisiert **Datenbank aktualisieren** Künstler, Alben, Titel und Playlisten.
5. Unter Android die Browseroption **App installieren** verwenden. Auf iOS Safari **Teilen → Zum Home-Bildschirm** wählen.

## Hinweise

- Kodi-Webserver und die verwendete Audiowiedergabe müssen vom Smartphone im lokalen WLAN erreichbar sein. Bei Browsern, die HTTP Basic-Auth für Audio-URLs blockieren, Kodi-Webserver-Zugangsdaten testweise deaktivieren und den Zugriff auf das vertrauenswürdige lokale WLAN beschränken.
- **Entwicklung mit VS Code Live Server:** Live Server und Kodi haben unterschiedliche Origins (Host/Port). Browser blockieren den JSON-RPC-Aufruf dann ohne passende CORS-Freigaben von Kodi; HTTP statt HTTPS ändert daran nichts. Für einen schnellen Test die App-Dateien im Kodi-Webserver-Verzeichnis bereitstellen und `http://<Kodi-IP>:<Port>/` aufrufen. Alternativ einen lokalen Reverse-Proxy mit CORS-Unterstützung verwenden. Kein `no-cors`-Modus: damit kann die App die JSON-RPC-Antwort nicht lesen.
- Service Worker werden nur von HTTPS oder `localhost` unterstützt. Auf Kodi über lokales HTTP stehen daher nicht zwingend App-Shell-Caching und PWA-Installationsfunktionen zur Verfügung. Metadaten und geladene Cover werden separat in IndexedDB gespeichert.
- MP3-Dateien werden nicht lokal zwischengespeichert. Die Kodi-Bibliothek enthält den lokalen Suchindex; Cover werden beim ersten Abruf als Blob im IndexedDB-Cache abgelegt.
- Kodi-JSON-RPC muss im Webserver verfügbar sein. Für den Zugriff außerhalb desselben Origins können zusätzliche CORS-Regeln nötig sein; empfohlen ist das Hosting direkt aus dem Kodi-Webserver-Verzeichnis.
