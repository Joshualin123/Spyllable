from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("polls", "0004_room_used_words_singlesession_used_words"),
    ]

    operations = [
        migrations.AddField(
            model_name="room",
            name="failed_players",
            field=models.JSONField(blank=True, default=list),
        ),
    ]
