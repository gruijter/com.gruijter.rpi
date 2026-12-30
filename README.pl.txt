Monitoruj stan systemu:
Temperatura GPU i CPU, obciążenie, skalowanie, użycie pamięci, użycie dysku, użytkownicy, przepustowość sieci Ethernet i Wi-Fi, GPIO i wiele więcej :)

Steruj z Homey:
Wyłącz lub uruchom ponownie system, zaktualizuj system operacyjny i kontroluj wyjścia GPIO.

Kontenery Docker:
Zatrzymywanie, uruchamianie i restartowanie kontenerów

Uruchamiaj polecenia CLI:
Z poziomu zaawansowanego flow możesz uruchomić dowolne polecenie (mam nadzieję, że wiesz, co robisz ;))

Jeśli brakuje restartu, aktualizacji lub Dockera:
Nowe wersje Raspberry Pi OS pytają o hasło administratora. Uruchom na RPi 'sudo raspi-config', wybierz System i wyłącz 'Admin Password'. Na pulpicie znajdziesz to w Control Centre, w sekcji System. Dla Dockera uruchom 'sudo usermod -aG docker', a po nim nazwę użytkownika. Funkcje pojawią się w Homey w ciągu godziny. Uwaga: każdy, kto zaloguje się jako ten użytkownik, będzie mógł sterować całym RPi.
