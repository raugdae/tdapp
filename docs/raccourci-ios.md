# Raccourci iPhone : envoyer une photo à TDApp

But : depuis l'appareil photo ou la photothèque, **Partager → TDApp** dépose la photo (ou un PDF) dans la boîte de réception « À trier ». Claude la lira ensuite via MCP pour remplir l'émetteur, le montant et l'échéance, et créer les tâches.

## 1. Créer un jeton

TDApp → **Paramètres → Raccourci iPhone → ＋ Nouveau jeton**. Copiez le jeton (`tdp_…`) : il n'est affiché qu'une fois.

Ce jeton ne permet **que** de déposer un document : il ne donne accès à aucune donnée. Si le téléphone est perdu, révoquez-le dans le même écran.

## 2. Créer le raccourci (app Raccourcis)

Nouveau raccourci, nommé « TDApp », puis ajouter les actions dans cet ordre :

1. **Réglages du raccourci (ⓘ)** → activer « Afficher dans la feuille de partage », types acceptés : *Images* et *PDF*.
   Ajouter « Si aucune entrée : **Prendre une photo** » (permet aussi de le lancer depuis l'écran d'accueil).
2. **Redimensionner l'image** → largeur **1600** (hauteur automatique), puis **Convertir l'image** → format **JPEG**, qualité 70 %.
   *(Les photos iPhone sont en HEIC et pèsent 3–5 Mo : illisibles pour Claude ou trop lourdes. 1600 px suffisent pour lire un ticket ; omettre ces étapes pour les PDF.)*
3. **Choisir dans le menu** « Type de document ? » avec les options :
   `Facture`, `Courrier`, `Ticket`, `Votation`, `Autre`.
   Dans chaque branche, **Texte** avec la valeur correspondante : `invoice`, `letter`, `receipt`, `vote`, `other`.
   Puis **Définir la variable** `type` sur le résultat du menu.
4. **Obtenir le contenu de l'URL** :
   - URL : `https://VOTRE-SOUS-DOMAINE/api/inbox?kind=` puis insérer la variable `type`
   - Méthode : **POST**
   - En-têtes : `Authorization` = `Bearer tdp_…` (votre jeton)
   - Corps de la requête : **Fichier** → l'image convertie (étape 2)
5. **Afficher la notification** : « Document envoyé à TDApp ✅ ».

## 3. Utilisation

- Photo d'une facture : Photos → Partager → **TDApp** → « Facture ».
- Ticket de caisse en magasin : lancer le raccourci depuis l'écran d'accueil → photo → « Ticket ».
- Le document apparaît dans **Documents → À trier** et une notification « Nouveau document à traiter » est créée.

## Dépannage

| Réponse | Cause |
|---|---|
| 401 | jeton invalide, révoqué ou faute de frappe dans `Bearer tdp_…` |
| 413 | fichier > 15 Mo |
| 415 | format non accepté (JPEG, PNG, WebP, HEIC, PDF) |
| 429 | plus de 30 envois par minute |
