Övervaka systemstatusen: GPU- och CPU-temperatur, belastning, skalning, minnesanvändning, diskanvändning, användare, ethernet- och wifi-bandbredd, GPIO och mer :)

Kontrollera från Homey: Stäng av eller starta om systemet, uppdatera operativsystemet och kontrollera GPIO-utgångar.

Docker-behållare: Stäng av, starta och starta om behållare.

Kör CLI-kommandon: Från ett avancerat flöde kan du köra valfritt kommando du vill (jag hoppas att du vet vad du gör ;))

Om omstart, uppdatering eller Docker saknas:
Nya versioner av Raspberry Pi OS frågar efter ett administratörslösenord. Kör 'sudo raspi-config' på din RPi, välj System och stäng av 'Admin Password'. På skrivbordet finns det i Control Centre, under System. För Docker kör du 'sudo usermod -aG docker' följt av ditt användarnamn. Funktionerna visas i Homey inom en timme. Obs: alla som loggar in som den här användaren kan då styra hela RPi:n.
