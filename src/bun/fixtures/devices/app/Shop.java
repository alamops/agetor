package com.acme.shop;

import android.app.Activity;
import android.os.Bundle;
import android.util.Log;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

/** A name, a button, and what came of them. */
public class Shop extends Activity {
  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    LinearLayout all = new LinearLayout(this);
    all.setOrientation(LinearLayout.VERTICAL);
    all.setPadding(40, 240, 40, 40);
    EditText name = new EditText(this);
    name.setHint("Name");
    name.setSingleLine(true);
    TextView said = new TextView(this);
    said.setText("Nothing paid yet");
    Button pay = new Button(this);
    pay.setText("Pay $54.00");
    pay.setAllCaps(false);
    pay.setOnClickListener((view) -> {
      said.setText("Paid by " + name.getText());
      Log.i("Shop", "paid by " + name.getText());
    });
    all.addView(name);
    all.addView(pay);
    all.addView(said);
    setContentView(all);
  }
}
