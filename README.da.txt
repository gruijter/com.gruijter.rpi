Overvåg systemstatus:
GPU- og CPU-temperatur, belastning, skalering, hukommelsesbrug, diskforbrug, brugere, ethernet- og wifi-båndbredde, GPIO og mere :)

Kontrol fra Homey:
Sluk eller genstart systemet, opdater OS'et, og styr outputtene fra GPIO.

Docker-containere:
Stop, start og genstart containere

Kør CLI-kommandoer:
Fra en avanceret flow kan du køre enhver kommando, du ønsker (jeg håber, du ved, hvad du laver ;))

Hvis genstart, opdatering eller Docker mangler:
Nye versioner af Raspberry Pi OS beder om en administratoradgangskode. Kør 'sudo raspi-config' på din RPi, vælg System, og slå 'Admin Password' fra. På skrivebordet finder du det i Control Centre under System. For Docker skal du køre 'sudo usermod -aG docker' efterfulgt af dit brugernavn. Funktionerne vises i Homey inden for en time. Bemærk: alle, der logger ind som denne bruger, kan derefter styre hele RPi'en.
