# Blender dans OpenCode et CodeNomad

## Première utilisation

Il faut Blender officiel 5.3 ou ultérieur sur la machine qui exécute OpenCode.
Pour la version locale, suivre la [compilation et l’installation](README.md#local-development-build).
Si Blender est installé ailleurs, définir `NEURALNOMADS_BLENDER_EXECUTABLE`
avec le chemin absolu de l’exécutable avant de démarrer OpenCode.

Le mode automatique conserve la scène choisie, même si une autre fenêtre
apparaît. Si la cible est fermée ou remplacée, sélectionner explicitement
l’instance voulue et demander une nouvelle lecture de la scène. Si le fichier
a changé sur disque, enregistrer sous un autre nom. Pour les fenêtres
graphiques, mettre à jour OpenCode Link avec la version fournie.

Choisir le point de départ en fonction de la scène :

- **Travailler sur une fenêtre ouverte** : installer et activer OpenCode Link
  dans Blender, puis demander « Utilise la fenêtre Blender ouverte et indique
  le nom de la scène et la sélection ». Si plusieurs fenêtres sont disponibles,
  préciser le fichier. Une fenêtre sans Link ne transmet pas ses modifications.
- **Créer une scène indépendante** : dans le panneau Blender de la conversation,
  choisir **Démarrer Blender sans interface**. Le plugin charge le Link fourni
  dans le processus privé. Aucune installation d’extension n’est requise pour
  ce mode. Pour utiliser BlenderKit, conserver ses paramètres utilisateur et
  activer son extension dans Blender.
- **Laisser l’agent choisir** : sans cible, il privilégie une fenêtre compatible disponible,
  sinon il reprend ou démarre une instance privée. Pour éviter une confusion,
  vérifier le fichier affiché avant de demander une modification.

Le choix **Prochaine instance : mes paramètres** concerne les prochains
démarrages de la conversation. Le décocher lance une nouvelle instance avec
les réglages d’usine. Les scènes ouvertes restent indépendantes.

## Consulter plusieurs scènes

Avec **Nouvelle instance** ou **Voir**, tu peux explorer une seconde scène
pendant que l’agent travaille sur la première. Quand elles diffèrent, le
panneau affiche par exemple **Vue : Jardin.blend · Agent : Maison.blend**.
Les commandes du panneau (navigation, sauvegarde, fermeture) concernent la
vue. Le rendu isolé reste associé à la scène qui l’a lancé, même si tu
changes de vue. Son bouton d’annulation précise la scène et la sortie.

Au prochain message envoyé quand l’agent est disponible, la scène choisie
devient sa cible. Pour continuer sur Maison, sélectionne **Voir · Maison.blend**
avant d’envoyer ton message. Tant qu’une opération est en cours, sa cible
reste protégée et l’agent ne reçoit pas la capture d’une autre scène.

Une scène sans fichier apparaît sous **Sans titre · 1**, **Sans titre · 2**,
etc. Après sauvegarde, le nom du fichier remplace ce libellé. Si deux noms
sont identiques, le panneau ajoute le dossier, puis le numéro si nécessaire.

## Exemple : du brouillon au fichier final

1. « Dans une nouvelle instance sans interface, crée une scène de studio avec
   une tasse bleue. Enregistre une première version dans le dossier du projet. »
2. Activer **Vue 3D directe**. Cliquer pour sélectionner, Maj + clic pour ajouter
   à la sélection, glisser pour tourner, Maj + glisser pour déplacer la vue,
   utiliser la molette pour zoomer. La bande sous l’image permet de changer
   de frame. À distance, utiliser les commandes Orbite/Déplacer et +/−.
3. « Montre-moi un aperçu de l’éclairage, sans exporter de fichier final. »
   Un calcul interne peut griser la vue et suspendre les commandes. Attendre
   la reprise avant de naviguer. La qualité de la vue ne détermine pas celle du rendu.
4. « Adoucis l’ombre et conserve la première version. » Mettre la lecture en
   pause, puis choisir **Sauvegarde incrémentale** pour passer au prochain nom
   libre, par exemple `Tasse_001.blend`. **Enregistrer** met à jour le fichier actif.
5. « Vérifie le cadrage sur le fichier enregistré et livre `Tasse.png` à côté
   de celui-ci. » Le rendu final s’exécute dans un autre Blender. La session
   reste disponible ; les modifications ultérieures ne changent pas ce rendu.

Lorsqu’une vue directe est active, le prochain message peut inclure une image
de cette vue (largeur maximale 640 pixels). Une image inchangée est ignorée.
Arrêter la vue directe pour désactiver ce contexte visuel.

## Capacité et suivi des rendus

`hosts(status)` présente les instances de la conversation. Son champ `capacity`
reprend `hosts(resources)` pour tout le service OpenCode : comparer `service`
et `at` avant de rapprocher deux relevés. Une liste locale vide reste possible
avec 4 places occupées par d’autres conversations. `slots` précise leur état,
`local`, la dernière mise à jour et les rendus internes. `untracked_workers`
signale les réservations héritées sans identité vérifiable. Une absence de
signal pendant une minute (`silent`) peut correspondre à un calcul long.
Elle ne déclenche aucun arrêt.

À saturation, les demandes attendent dans l’ordre d’arrivée, jusqu’à 60 s
par défaut (`NEURALNOMADS_BLENDER_WAIT_MS`, en millisecondes). La file accepte
64 demandes. Une place libérée réveille une demande. Seules les instances
privées consomment ces places. Pour une fenêtre graphique absente de `desktop`,
vérifier le statut de l’offre, le service et le dossier de configuration dans
les préférences d’OpenCode Link. L’ouverture du fichier seule ne suffit pas.

Le panneau suit les tâches `blender_render` du même dossier et du même service.
Les autres conversations apparaissent sans chemin ni commande d’annulation.
Les résultats restent visibles 30 s. La durée restante repose sur les images
déjà calculées ; les échantillons dépendent du moteur. Un rendu interne ou
graphique peut afficher l’image courante même avec **0/2 places de rendu** :
ces places concernent les opérations réservées par le plugin. Pour le suivi
graphique, associer la fenêtre et installer la version mise à jour de Link.

## Réglages et budget

**Automatique** autorise les optimisations de rendu et les paramètres demandés
par l’agent. **Scène** privilégie le moteur, la résolution, les échantillons et
les réglages de calcul du fichier. Les formats de sortie pris en charge par
`blender_render` sont PNG, séquence PNG et MP4 H.264.

Le **Budget de production** est désactivé par défaut. L’activer, renseigner
les limites utiles puis choisir **Appliquer les limites**. Un champ vide
signifie « illimité ». Seuls les champs modifiés sont appliqués.

- Durée : heures, minutes et secondes, jusqu’à 168 h. Le décompte démarre à
  l’application et continue pendant les pauses. L’expiration bloque les nouveaux
  rendus sans interrompre celui qui est déjà lancé.
- Une vidéo de 48 images compte pour **un rendu et 48 images**. Le débit a
  lieu au lancement, y compris si le rendu est ensuite annulé.
- RAM : mégaoctets décimaux (8 000 Mo = 8 milliards d’octets). La limite
  concerne les transactions du processus privé sous Windows ou Linux, pas
  la mémoire vidéo ni la consommation totale de la machine.
- **Avancé** : largeur × hauteur × échantillons × images estime le travail
  de rendu. Les aperçus et les diagnostics ont leurs propres limites.

Les limites du panneau persistent par conversation ; l’agent ne peut pas les
réinitialiser avec son outil de budget. Désactiver le budget les efface.

## Reprendre la main et dépanner

Pour poursuivre dans l’interface de Blender, activer Link et choisir
**Transférer vers Blender**. La fermeture de l’instance privée attend la
confirmation du document par la fenêtre ouverte. En cas d’échec, vérifier
le fichier et l’extension avant de réessayer.

| Symptôme                                                | Action                                                                                                                                                               |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Le démarrage échoue avec les paramètres utilisateur     | Essayer une nouvelle instance en réglages d’usine, puis vérifier les extensions.                                                                                     |
| Un champ du budget garde le curseur                     | Vérifier que la version de CodeNomad inclut le [correctif de focus](https://github.com/NeuralNomadsAI/CodeNomad/pull/2552). Contrôler les valeurs avant d’appliquer. |
| Le rendu est refusé pour modifications non enregistrées | Enregistrer la scène ou demander à l’agent de rendre une copie temporaire.                                                                                           |
| Un script échoue                                        | Demander à l’agent le chemin de récupération, contrôler la copie restaurée et l’enregistrer sous un nouveau nom. Les fichiers externes ne sont pas tous restaurés.   |
| Un cache de simulation est « non vérifié »              | Vérifier le dossier et les images couvertes. Certains caches intégrés au `.blend` ne fournissent pas de preuve exploitable.                                          |

Avant de recharger le plugin ou de fermer OpenCode, enregistrer les scènes
utiles. Les copies de secours ne remplacent pas les sauvegardes du projet.
