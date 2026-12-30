Surveillez l'état du système :  
Température et charge du GPU et CPU, mise à l'échelle, utilisation de la mémoire, utilisation du disque, utilisateurs, bande passante ethernet et wifi, GPIO, et bien plus encore :)

Contrôlez depuis Homey :  
Éteignez ou redémarrez le système, mettez à jour le système d'exploitation et contrôlez les sorties du GPIO.

Conteneurs Docker :  
Arrêtez, démarrez et redémarrez les conteneurs.

Exécutez des commandes CLI :  
Depuis un flux avancé, vous pouvez exécuter la commande de votre choix (j'espère que vous savez ce que vous faites ;))

Si le redémarrage, la mise à jour ou Docker manque :
Les nouvelles versions de Raspberry Pi OS demandent un mot de passe administrateur. Exécutez 'sudo raspi-config' sur votre RPi, choisissez System et désactivez 'Admin Password'. Sur le bureau, vous le trouverez dans Control Centre, sous System. Pour Docker, exécutez 'sudo usermod -aG docker' suivi de votre nom d'utilisateur. Les fonctions apparaissent dans Homey en moins d'une heure. Attention : toute personne connectée avec cet utilisateur peut alors contrôler tout le RPi.
