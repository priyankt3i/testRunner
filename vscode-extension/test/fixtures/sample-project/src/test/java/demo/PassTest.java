package demo; import org.testng.annotations.Test;
public class PassTest { @Test(groups = {"smoke", "regression"}) public void ok() {} @Test(groups = "sanity") public void ok2() {} }
